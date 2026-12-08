// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CO, companyLabel } from '../_support/crm.ts';
import {
  ADMIN, C, R, USER, W, bob, cast, chain, done, enrolled, key, label, live, outputOf, rest, settle, skipped, stepLog, trigger,
  type Enrollment, type Step,
} from '../_support/workflows.ts';
import { ATTENTION, CORE, asksToRepublish, byWorkflow, publisherRoleLoses } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const BRANCHES = [
  { id: 'found', next: null },
  { id: 'created', next: null },
  { id: 'several', next: null },
];

function findCompany(name: string, labelId: string, create: boolean): Step {
  return { id: key('find'), kind: 'find-create', recordKind: 'company', by: { field: 'name', value: name }, ...(create ? { create: { name } } : {}), link: { labelId }, branches: BRANCHES };
}

async function fromForm(h: Harness, expect: Expect, name: string, steps: Step[], as: { who?: string } = {}) {
  const t = trigger(W.TRIGGERS.inboundWebhook, { mapping: { email: 'email' }, keep: ['company'], mayAddContacts: false, requireSignature: false });
  const w = await live(h, expect, name, chain([t], steps), as);
  const url = w.inboundWebhooks.find((x) => x.triggerId === t.id)?.url;
  if (!url) throw new Error('the published workflow shows no inbound webhook address');
  return { w, url };
}

async function answers(h: Harness, expect: Expect, url: string, workflowId: string, contactId: string, payload: Record<string, unknown>, who = USER): Promise<Enrollment> {
  const response = await h.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  expect.ok(response.status >= 200 && response.status < 300, `the webhook takes the answers (status ${response.status})`);
  const started = await enrolled(h, expect, workflowId, contactId, 'the answers to enrol the Contact', who);
  return settle(h, expect, started.id, undefined, 'the Enrollment to rest', who);
}

async function companiesNamed(h: Harness, expect: Expect, name: string) {
  return (await done(expect, rest(h, ADMIN), CO.CompanyList, { filter: { field: 'name', op: 'is', value: name }, limit: 50 }, `finding Companies called ${name}`)).companies;
}

async function linksOf(h: Harness, expect: Expect, recordId: string) {
  return (await done(expect, rest(h, ADMIN), R.LinkList, { recordId }, 'listing links')).links;
}

async function onlyOne(h: Harness, expect: Expect, email: string, keep: string): Promise<void> {
  const list = await done(expect, rest(h, ADMIN), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 500 }, `finding Contacts with ${email}`);
  for (const c of list.contacts) if (c.id !== keep) await done(expect, rest(h, ADMIN), C.ContactDelete, { id: c.id }, 'moving an older copy to the trash');
}

const LINK_TOOLS = ['records.link-labels.list', 'records.link-labels.create', 'records.links.list', 'companies.create', 'companies.list'];
const TOOLS = [...CORE, ...LINK_TOOLS];

export const uses: BindingFile['uses'] = {
  'workflows.action.find-create.ac1': [...TOOLS, 'contacts.list', 'contacts.delete'],
  'workflows.action.find-create.ac2': [...TOOLS, ...ATTENTION, 'contacts.list', 'contacts.delete'],
  'workflows.action.find-create.ac3': [...TOOLS, 'contacts.list', 'contacts.delete'],
  'workflows.action.find-create.ac4': [...TOOLS, 'contacts.list', 'contacts.delete'],
  'workflows.action.find-create.ac5': [...TOOLS, 'contacts.list', 'contacts.delete'],
  'workflows.action.find-create.ac6': [...TOOLS, 'contacts.list', 'contacts.delete'],
};

export default {
  'workflows.action.find-create.ac1': async ({ h, expect }) => {
    const a = await cast(h, expect, 'Ada Lovelace');
    await onlyOne(h, expect, ident(h, 'ada@example.com'), a.id);
    const nw = await done(expect, rest(h, ADMIN), CO.CompanyCreate, { name: 'Northwind', domain: `northwind-${key('d')}.example` }, 'adding Northwind');
    const employee = await companyLabel(h, expect, 'employee');
    const step = findCompany('{{trigger.company}}', employee.id, false);
    const { w, url } = await fromForm(h, expect, 'New enquiry', [step]);
    const e = await answers(h, expect, url, w.id, a.id, { email: ident(h, 'ada@example.com'), company: 'Northwind' });
    expect.equal(stepLog(expect, e, step.id, 'the find step').branch, 'found', 'the step finds Northwind');
    const links = await linksOf(h, expect, a.id);
    expect.ok(links.some((l) => l.other.id === nw.id && l.labelId === employee.id), "Ada is linked to Northwind as 'employee'");
    expect.ok(JSON.stringify(outputOf(expect, e, step.id, 'the find step')).includes(nw.id), 'later steps can use Northwind');
  },

  'workflows.action.find-create.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await onlyOne(h, expect, ident(h, 'bob@example.com'), b.id);
    const employee = await companyLabel(h, expect, 'employee');
    const step = findCompany('Contoso', employee.id, true);
    const before = (await companiesNamed(h, expect, 'Contoso')).length;
    await publisherRoleLoses(h, 'companies', 'create', async (lose) => {
      const { w, url } = await fromForm(h, expect, 'New enquiry', [step]);
      await lose();
      const e = await answers(h, expect, url, w.id, b.id, { email: ident(h, 'bob@example.com') });
      skipped(expect, e, step.id, [], "the publisher's Role lacks create in Companies");
      expect.equal(e.status, 'finished', 'the Enrollment goes on');
      await asksToRepublish(h, expect, 'New enquiry', "the publisher's Role lacks create in Companies");
    });
    expect.equal((await companiesNamed(h, expect, 'Contoso')).length, before, 'nothing is created');
  },

  'workflows.action.find-create.ac3': async ({ h, expect }) => {
    const cy = await cast(h, expect, 'Cy');
    await onlyOne(h, expect, ident(h, 'cy@example.com'), cy.id);
    const employee = await companyLabel(h, expect, 'employee');
    const step = findCompany('{{trigger.company}}', employee.id, false);
    const { w, url } = await fromForm(h, expect, 'New enquiry', [step]);
    const e = await answers(h, expect, url, w.id, cy.id, { email: ident(h, 'cy@example.com') });
    skipped(expect, e, step.id, ['nothing to search by'], 'a find step with no answer to search by');
  },

  'workflows.action.find-create.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await onlyOne(h, expect, ident(h, 'bob@example.com'), b.id);
    const name = `Contoso ${key('c')}`;
    const employee = await companyLabel(h, expect, 'employee');
    const step = findCompany(name, employee.id, true);
    const { w, url } = await fromForm(h, expect, 'New enquiry', [step]);
    const e = await answers(h, expect, url, w.id, b.id, { email: ident(h, 'bob@example.com') });
    expect.equal(stepLog(expect, e, step.id, 'the find step').branch, 'created', 'the step creates the Company');
    const made = await companiesNamed(h, expect, name);
    expect.equal(made.length, 1, `the Company '${name}' is created`);
    const contoso = made[0];
    if (!contoso) return;
    expect.ok((await linksOf(h, expect, b.id)).some((l) => l.other.id === contoso.id), 'and linked to Bob');
    await byWorkflow(h, expect, contoso.id, w.id, USER, 'creating the Company');
  },

  'workflows.action.find-create.ac5': async ({ h, expect }) => {
    const a = await cast(h, expect, 'Ada Lovelace');
    await onlyOne(h, expect, ident(h, 'ada@example.com'), a.id);
    const name = `Acme Labs ${key('c')}`;
    for (const n of [1, 2]) await done(expect, rest(h, ADMIN), CO.CompanyCreate, { name, domain: `acme-labs-${key('d')}-${n}.example` }, `adding '${name}' number ${n}`);
    const employee = await companyLabel(h, expect, 'employee');
    const step = findCompany(name, employee.id, false);
    const { w, url } = await fromForm(h, expect, 'New enquiry', [step]);
    const e = await answers(h, expect, url, w.id, a.id, { email: ident(h, 'ada@example.com') });
    expect.equal(stepLog(expect, e, step.id, 'the find step').branch, 'several', "Ada takes the 'several found' branch");
    expect.equal((await linksOf(h, expect, a.id)).length, 0, 'nothing is linked');
  },

  'workflows.action.find-create.ac6': async ({ h, expect }) => {
    const a = await cast(h, expect, 'Ada Lovelace');
    await onlyOne(h, expect, ident(h, 'ada@example.com'), a.id);
    const b = await bob(h, expect);
    await onlyOne(h, expect, ident(h, 'bob@example.com'), b.id);
    const referred = await label(h, expect, 'referred by');
    const step: Step = { id: key('find'), kind: 'find-create', recordKind: 'contact', by: { field: 'email', value: ident(h, 'bob@example.com') }, link: { labelId: referred.id }, branches: BRANCHES };
    const { w, url } = await fromForm(h, expect, 'New enquiry', [step]);
    await answers(h, expect, url, w.id, a.id, { email: ident(h, 'ada@example.com') });
    expect.ok((await linksOf(h, expect, a.id)).some((l) => l.other.id === b.id), "Ada is linked to Bob as 'referred by'");
  },
} satisfies Bindings;
