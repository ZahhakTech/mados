// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import * as CO from '../contracts/companies.ts';
import * as CS from '../contracts/consent.ts';
import * as I from '../contracts/imports.ts';
import * as O from '../contracts/opportunities.ts';
import * as R from '../contracts/records.ts';
import * as T from '../contracts/tasks.ts';
import * as PL from '../contracts/platform.ts';
import { ADMIN, BIRCH_ADMIN, C, call, done, forbidden, poll, refused, rest } from '../_support/steps.ts';
import { W, notEnrolled, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, listening } from '../workflows/helpers-triggers.ts';

const SOURCE = 'hubspot';
const USER = 'Acme User';
const TOOLS = ['imports.sources.connect', 'imports.sources.start', 'imports.get', 'contacts.list'];

let n = 0;
const unique = (what: string) => `${what}-${Date.now().toString(36)}-${(n++).toString(36)}`;

function person(id: string, firstName: string, lastName: string, email: string, extra: Record<string, unknown> = {}) {
  return {
    kind: 'contact' as const,
    id,
    firstName,
    lastName,
    email,
    phone: null,
    companyName: null,
    companyId: null,
    tags: [] as string[],
    fields: {},
    ownerId: null,
    source: null,
    address: null,
    dateOfBirth: null,
    timeZone: null,
    dnd: { all: false, channels: [] },
    createdAt: null,
    ...extra,
  };
}

function business(h: Harness, input: { contacts?: ReturnType<typeof person>[]; notes?: unknown[]; tasks?: unknown[]; companies?: unknown[]; fields?: unknown[]; pipelines?: unknown[]; opportunities?: unknown[]; users?: { id: string; name: string; email: string | null }[] } = {}) {
  const token = unique('key');
  const made = h.fakes.importSources.addBusiness(SOURCE, { id: unique('loc'), name: unique('Business'), ...(input as object) }, { token });
  return { token, business: made };
}

async function connect(h: Harness, expect: Expect, token: string, who = ADMIN, subAccount = 'Acme') {
  const out = await done(expect, rest(h, who, subAccount), I.SourceConnect, { source: SOURCE, token }, 'connecting the other CRM with its key');
  if (!out.connection) throw new Error(`the key's one business was not connected: ${JSON.stringify(out).slice(0, 300)}`);
  return out.connection;
}

async function imported(h: Harness, expect: Expect, connectionId: string, choices: Partial<In<typeof I.SourceStart>> = {}) {
  const started = await done(expect, rest(h, ADMIN), I.SourceStart, { connectionId, ...choices }, 'starting the import');
  return finished(h, expect, started.id);
}

async function finished(h: Harness, expect: Expect, id: string) {
  return poll(async () => {
    await h.engine?.settle();
    const now = await done(expect, rest(h, ADMIN), I.ImportGet, { id }, 'reading the import');
    return now.status === 'finished' ? now : null;
  }, 'the import finishing', 90_000);
}

async function withEmail(h: Harness, expect: Expect, email: string) {
  const out = await done(expect, rest(h, ADMIN), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 10 }, `the Contacts with ${email}`);
  return out.contacts.filter((c) => c.deletedAt === null);
}

export const uses: BindingFile['uses'] = {
  'platform.import.crm.ac1': [...TOOLS, 'imports.sources.preview', 'companies.list', 'pipelines.list', 'opportunities.list', 'consent.list'],
  'platform.import.crm.ac3': [...TOOLS, 'records.timeline.list', 'tasks.list'],
  'platform.import.crm.ac4': TOOLS,
  'platform.import.crm.ac5': [...TOOLS, 'contacts.create', 'imports.remove'],
  'platform.import.crm.ac6': ['imports.sources.connect', 'imports.sources.list'],
  'platform.import.crm.ac7': [...TOOLS, 'imports.sources.preview'],
  'platform.import.crm.ac8': TOOLS,
  'platform.import.crm.ac2': [...TOOLS, 'imports.sources.preview'],
  'platform.import.crm.ac9': [...TOOLS, 'needs-attention.list'],
  'platform.import.crm.ac10': [...TOOLS, ...LISTEN_TOOLS],
  'platform.import.crm.ac11': ['imports.sources.connect'],
  'platform.import.crm.ac12': ['imports.sources.connect', 'imports.sources.list'],
  'platform.import.crm.ac13': ['imports.sources.connect', 'imports.sources.list', 'imports.sources.start'],
  'platform.import.crm.ac14': [...TOOLS, 'contacts.create', 'imports.remove', 'companies.list', 'pipelines.list', 'opportunities.list', 'records.timeline.list', 'tasks.list'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'platform.import.crm.ac1': async ({ h, expect }) => {
    const company = { kind: 'company', id: unique('co'), name: unique('Northwind'), domain: null, phone: null, email: null, address: null, fields: {}, ownerId: null };
    const budget = { id: unique('f'), object: 'contact', name: 'Budget', type: 'number', options: [] };
    const phone = `+1415555${String(1000 + (n++ % 9000))}`;
    const ada = person(unique('c'), 'Ada', 'Lovelace', `${unique('ada')}@example.com`, {
      phone, tags: ['vip'], companyId: company.id, companyName: company.name, fields: { [budget.id]: 5000 }, dnd: { all: false, channels: ['sms'] },
    });
    const sales = { id: unique('p'), name: unique('Sales'), stages: [{ id: unique('s'), name: 'New' }, { id: unique('s'), name: 'Proposal' }, { id: unique('s'), name: 'Won' }] };
    const deal = { kind: 'opportunity', id: unique('o'), name: 'Ada deal', pipelineId: sales.id, stageId: sales.stages[1]?.id ?? '', status: 'open', value: 1200, currency: 'USD', contactId: ada.id, companyId: company.id, ownerId: null, closeDate: null, fields: {}, createdAt: null };
    const { token } = business(h, { companies: [company], fields: [budget], contacts: [ada], pipelines: [sales], opportunities: [deal] });
    const connection = await connect(h, expect, token);
    const plan = await done(expect, rest(h, ADMIN), I.SourcePreview, { connectionId: connection.id }, 'previewing the import');
    const mails = h.fakes.email.sent.length;
    const texts = h.fakes.sms.sent.length;
    const run = await imported(h, expect, connection.id);
    expect.equal([run.records?.company.made, run.records?.contact.made, run.records?.opportunity.made], [1, 1, 1], 'the import shows it finished with what it brought of each kind');
    const northwind = await done(expect, rest(h, ADMIN), CO.CompanyList, { filter: { field: 'name', op: 'is', value: company.name }, limit: 5 }, 'Northwind in Acme');
    expect.equal(northwind.companies.length, 1, 'Northwind is in Acme');
    const here = (await withEmail(h, expect, ada.email))[0];
    if (!here) throw new Error('the import did not bring Ada in');
    expect.ok(here.tags.some((t) => t.name === 'vip'), `Ada has her tag: ${JSON.stringify(here.tags)}`);
    const key = plan.fields.find((f) => f.sourceId === budget.id)?.key ?? 'budget';
    expect.equal(String((here.fields as Record<string, unknown>)[key] ?? ''), '5000', `her Budget value (${key})`);
    const states = (await done(expect, rest(h, ADMIN), CS.ConsentList, { contactId: here.id }, "Ada's consent")).states;
    expect.ok(states.some((st) => st.channel === 'sms' && st.status === 'withdrawn'), `her SMS DND: ${JSON.stringify(states.map((st) => [st.channel, st.status]))}`);
    const pipeline = (await done(expect, rest(h, ADMIN), O.PipelineList, {}, "Acme's pipelines")).pipelines.find((p) => p.name === sales.name);
    expect.equal(pipeline?.stages.map((st) => st.name) ?? null, ['New', 'Proposal', 'Won'], `a '${sales.name}' pipeline with the same stages`);
    const deals = await done(expect, rest(h, ADMIN), O.OpportunityList, { pipelineId: pipeline?.id ?? '', limit: 10 }, 'its Opportunities');
    expect.equal(deals.opportunities.map((o) => [o.name, o.contactId]), [['Ada deal', here.id]], 'her Opportunity is in it');
    const toAda = h.fakes.email.sent.slice(mails).filter((m) => JSON.stringify((m as { to?: unknown }).to ?? '').toLowerCase().includes(ada.email.toLowerCase()));
    expect.equal([toAda.length, h.fakes.sms.sent.slice(texts).filter((m) => m.to === phone).length], [0, 0], 'and nothing is sent');
  },
  'platform.import.crm.ac2': async ({ h, expect }) => {
    const sam = h.world.user('Sam');
    const theirSam = { id: unique('u'), name: 'Sam there', email: sam.email };
    const stranger = { id: unique('u'), name: 'Nobody here', email: `${unique('nobody')}@example.com` };
    const bob = person(unique('c'), 'Bob', 'Stone', `${unique('bob')}@example.com`, { ownerId: theirSam.id });
    const dan = person(unique('c'), 'Dan', 'Field', `${unique('dan')}@example.com`, { ownerId: stranger.id });
    const { token } = business(h, { users: [theirSam, stranger], contacts: [bob, dan] });
    const connection = await connect(h, expect, token);
    const plan = await done(expect, rest(h, ADMIN), I.SourcePreview, { connectionId: connection.id }, 'previewing the import');
    const matched = Object.fromEntries(plan.users.map((u) => [u.sourceId, u.userId]));
    expect.equal([matched[theirSam.id] ?? null, stranger.id in matched ? matched[stranger.id] : 'missing'], [sam.id, null], "the preview matches the user with Sam's email to Sam and leaves the other unmatched");
    await imported(h, expect, connection.id);
    expect.equal((await withEmail(h, expect, bob.email)).map((c) => c.ownerId), [sam.id], 'Bob is owned by Sam');
    expect.equal((await withEmail(h, expect, dan.email)).map((c) => c.ownerId), [null], 'what the other user owned has no owner');
  },

  'platform.import.crm.ac3': async ({ h, expect }) => {
    const sam = h.world.user('Sam');
    const theirSam = { id: unique('u'), name: 'Sam there', email: sam.email };
    const ada = person(unique('c'), 'Ada', 'Lovelace', `${unique('ada')}@example.com`);
    const body = `Called about the renewal ${unique('n')}`;
    const title = `Send the proposal ${unique('t')}`;
    const note = { kind: 'note', id: unique('note'), body, about: [{ kind: 'contact', id: ada.id }], ownerId: null, at: null };
    const task = { kind: 'task', id: unique('task'), title, body: null, dueAt: new Date(h.clock.now() + 3 * 86_400_000).toISOString(), done: false, ownerId: theirSam.id, about: [{ kind: 'contact', id: ada.id }] };
    const { token } = business(h, { users: [theirSam], contacts: [ada], notes: [note], tasks: [task] });
    const connection = await connect(h, expect, token);
    await imported(h, expect, connection.id);
    const here = (await withEmail(h, expect, ada.email))[0];
    if (!here) throw new Error('the import did not bring Ada in');
    const page = await done(expect, rest(h, ADMIN), R.TimelineList, { recordId: here.id, limit: 50 }, "Ada's page");
    expect.ok(page.entries.some((e) => e.type === 'note' && e.summary.includes(body)), `Ada's page shows the note: ${JSON.stringify(page.entries.map((e) => [e.type, e.summary.slice(0, 60)]))}`);
    const tasks = (await done(expect, rest(h, ADMIN), T.TaskList, { assigneeId: sam.id, limit: 500 }, "Sam's tasks")).tasks.filter((t) => t.title === title);
    expect.equal(tasks.map((t) => [t.recordIds.includes(here.id), t.assigneeIds]), [[true, [sam.id]]], 'the task is linked to Ada and assigned to Sam');
  },

  'platform.import.crm.ac4': async ({ h, expect }) => {
    const ada = person(unique('c'), 'Ada', 'Lovelace', `${unique('ada')}@example.com`);
    const { token, business: there } = business(h, { contacts: [ada] });
    const connection = await connect(h, expect, token);
    await imported(h, expect, connection.id);
    const bob = person(unique('c'), 'Bob', 'Stone', `${unique('bob')}@example.com`);
    there.contacts = [{ ...ada, lastName: 'King' }, bob];
    const again = await imported(h, expect, connection.id);
    const adas = await withEmail(h, expect, ada.email);
    expect.equal(adas.map((c) => c.lastName), ['King'], "Ada's last name is updated, and she is not added twice");
    expect.equal((await withEmail(h, expect, bob.email)).length, 1, 'Bob is added');
    expect.equal(
      [again.records?.contact.made, again.records?.contact.updated, again.records?.company.made, again.records?.opportunity.made],
      [1, 1, 0, 0],
      'the second import adds only Bob and updates Ada: no Contact, Company or Opportunity twice',
    );
  },

  'platform.import.crm.ac5': async ({ h, expect }) => {
    const email = `${unique('cy')}@example.com`;
    const cy = await done(expect, rest(h, ADMIN), C.ContactCreate, { firstName: 'Cy', lastName: 'Young', email }, 'Acme holds Cy');
    const { token } = business(h, { contacts: [person(unique('c'), 'Cy', 'Young', email, { tags: ['from-crm'] })] });
    const connection = await connect(h, expect, token);
    const run = await imported(h, expect, connection.id);
    const found = await withEmail(h, expect, email);
    expect.equal(found.map((c) => c.id), [cy.id], 'the import updates Cy instead of adding a second Contact');
    expect.ok(found[0]?.tags.some((t) => t.name === 'from-crm') === true, `Cy takes what the other CRM holds: ${JSON.stringify(found[0]?.tags)}`);
    await done(expect, rest(h, ADMIN), I.ImportRemove, { id: run.id }, 'removing the import');
    expect.equal((await withEmail(h, expect, email)).map((c) => c.id), [cy.id], 'removing the import later leaves Cy');
  },

  'platform.import.crm.ac6': async ({ h, expect }) => {
    const parentToken = unique('agency-key');
    const parentId = unique('agency');
    const one = h.fakes.importSources.addBusiness(SOURCE, { id: unique('loc'), name: unique('North') }, { parentToken, parentId });
    const two = h.fakes.importSources.addBusiness(SOURCE, { id: unique('loc'), name: unique('South') }, { parentToken, parentId });
    const before = (await done(expect, rest(h, ADMIN), I.SourceList, {}, 'what Acme imports from')).connections.length;
    const asked = await done(expect, rest(h, ADMIN), I.SourceConnect, { source: SOURCE, token: parentToken, parentId }, 'connecting a key that reaches two businesses');
    expect.equal(
      [asked.connection, asked.businesses.map((b) => b.id).sort()],
      [null, [one.id, two.id].sort()],
      'they choose from the businesses the key reaches',
    );
    expect.equal((await done(expect, rest(h, ADMIN), I.SourceList, {}, 'what Acme imports from')).connections.length, before, 'nothing is kept until they choose');
    const chosen = await done(expect, rest(h, ADMIN), I.SourceConnect, { source: SOURCE, token: parentToken, parentId, businessId: two.id }, 'choosing the second business');
    expect.equal(chosen.connection?.business.id ?? null, two.id, 'Acme imports from the business they chose');
  },

  'platform.import.crm.ac7': async ({ h, expect }) => {
    const ada = person(unique('c'), 'Ada', 'Lovelace', `${unique('ada')}@example.com`);
    const sales = { id: unique('p'), name: 'Sales', stages: [{ id: unique('s'), name: 'New' }] };
    const old = { id: unique('p'), name: 'Old deals', stages: [{ id: unique('s'), name: 'Open' }] };
    const deal = { kind: 'opportunity', id: unique('o'), name: 'Old deal', pipelineId: old.id, stageId: old.stages[0]?.id ?? '', status: 'open', value: 100, currency: 'USD', contactId: ada.id, companyId: null, ownerId: null, closeDate: null, fields: {}, createdAt: null };
    const { token } = business(h, { contacts: [ada], pipelines: [sales, old], opportunities: [deal] });
    const connection = await connect(h, expect, token);
    const plan = await done(expect, rest(h, ADMIN), I.SourcePreview, { connectionId: connection.id }, 'previewing the import');
    expect.equal(plan.pipelines.map((p) => p.name).sort(), ['Old deals', 'Sales'], 'the preview lists both pipelines');
    const run = await imported(h, expect, connection.id, { pipelines: [{ sourceId: old.id, action: 'skip' }] });
    const skipped = run.problems.filter((p) => p.kind === 'opportunity' && p.sourceId === deal.id);
    expect.equal(skipped.length, 1, `the import finishes and lists the Opportunity as skipped: ${JSON.stringify(run.problems)}`);
    expect.ok(/pipeline/i.test(skipped[0]?.reason ?? ''), `saying its pipeline was left out: '${skipped[0]?.reason ?? ''}'`);
  },

  'platform.import.crm.ac8': async ({ h, expect }) => {
    const people = [1, 2, 3, 4, 5].map((i) => person(unique('c'), `Person${i}`, 'Busy', `${unique(`p${i}`)}@example.com`));
    const { token } = business(h, { contacts: people });
    const connection = await connect(h, expect, token);
    const size = h.fakes.importSources.pageSize;
    h.fakes.importSources.pageSize = 2;
    try {
      const started = await done(expect, rest(h, ADMIN), I.SourceStart, { connectionId: connection.id }, 'starting the import');
      h.fakes.importSources.unavailableNext(SOURCE, 2, 60_000);
      const waiting = await poll(async () => {
        await h.engine?.settle();
        const now = await done(expect, rest(h, ADMIN), I.ImportGet, { id: started.id }, 'reading the import');
        return now.waiting ? now : now.status === 'finished' ? now : null;
      }, 'the import waiting for its source', 60_000);
      expect.ok(waiting.status === 'running' && waiting.waiting !== null, `the import waits for the other CRM: ${JSON.stringify({ status: waiting.status, waiting: waiting.waiting })}`);
      const done_ = await poll(async () => {
        await h.clock.advance(61_000);
        await h.engine?.settle();
        const now = await done(expect, rest(h, ADMIN), I.ImportGet, { id: started.id }, 'reading the import');
        return now.status === 'finished' ? now : null;
      }, 'the import finishing after its source was busy', 90_000);
      expect.equal(done_.records?.contact.made ?? null, people.length, 'it finishes with every Contact');
      for (const p of people) expect.equal((await withEmail(h, expect, p.email)).length, 1, `${p.firstName} is added once`);
    } finally {
      h.fakes.importSources.pageSize = size;
    }
  },

  'platform.import.crm.ac9': async ({ h, expect }) => {
    const people = [1, 2, 3, 4, 5].map((i) => person(unique('c'), `Person${i}`, 'Stopped', `${unique(`s${i}`)}@example.com`));
    const { token, business: there } = business(h, { contacts: people });
    const connection = await connect(h, expect, token);
    const size = h.fakes.importSources.pageSize;
    h.fakes.importSources.pageSize = 2;
    try {
      const started = await done(expect, rest(h, ADMIN), I.SourceStart, { connectionId: connection.id }, 'starting the import');
      h.fakes.importSources.revoke(SOURCE, token);
      const stopped = await poll(async () => {
        await h.engine?.settle();
        const now = await done(expect, rest(h, ADMIN), I.ImportGet, { id: started.id }, 'reading the import');
        return now.status === 'stopped' || now.status === 'finished' ? now : null;
      }, 'the import stopping', 60_000);
      expect.equal(stopped.status, 'stopped', 'the import stops');
      const items = (await done(expect, rest(h, ADMIN), PL.NeedsAttentionList, {}, "Acme's Needs attention")).items;
      expect.ok(items.some((i) => /import|key/i.test(`${i.title} ${i.detail ?? ''}`)), `Needs attention says so: ${JSON.stringify(items.map((i) => i.title))}`);
      const fresh = unique('key');
      h.fakes.importSources.addBusiness(SOURCE, there, { token: fresh });
      const again = await connect(h, expect, fresh);
      const resumed = await done(expect, rest(h, ADMIN), I.SourceStart, { connectionId: again.id }, 'starting it again with the new key');
      const end = await finished(h, expect, resumed.id);
      expect.equal(end.records?.contact.made ?? null, people.length - (stopped.records?.contact.made ?? 0), 'it goes on where it stopped');
      for (const p of people) expect.equal((await withEmail(h, expect, p.email)).length, 1, `${p.firstName} is in Acme once`);
    } finally {
      h.fakes.importSources.pageSize = size;
    }
  },

  'platform.import.crm.ac10': async ({ h, expect }) => {
    const tag = unique('vip');
    const wf = await listening(h, expect, unique('VIP welcome'), trigger(W.TRIGGERS.tagAdded, { tag }));
    const ada = person(unique('c'), 'Ada', 'Lovelace', `${unique('ada')}@example.com`, { tags: [tag] });
    const { token } = business(h, { contacts: [ada] });
    const connection = await connect(h, expect, token);
    const mails = h.fakes.email.sent.length;
    await imported(h, expect, connection.id);
    const found = (await withEmail(h, expect, ada.email))[0];
    if (!found) throw new Error('the import did not bring Ada in');
    expect.ok(found.tags.some((t) => t.name === tag), `Ada comes in with the tag: ${JSON.stringify(found.tags)}`);
    await h.clock.advance(60_000);
    await h.engine?.settle();
    await notEnrolled(h, expect, wf.id, found.id, 'the import added the tag: the workflow does not start');
    const toAda = h.fakes.email.sent.slice(mails).filter((m) => JSON.stringify((m as { to?: unknown }).to ?? '').toLowerCase().includes(ada.email.toLowerCase()));
    expect.equal(toAda.length, 0, 'and nothing is sent to Ada');
  },

  'platform.import.crm.ac11': async ({ h, expect }) => {
    const { token } = business(h);
    forbidden(expect, await call(rest(h, USER), I.SourceConnect, { source: SOURCE, token }), 'a User without the right to manage settings connecting the other CRM');
  },

  'platform.import.crm.ac12': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, ADMIN), I.SourceList, {}, 'what Acme imports from')).connections.length;
    const message = refused(expect, await call(rest(h, ADMIN), I.SourceConnect, { source: SOURCE, token: unique('not-a-key') }), 'invalid_input', 'a key the other CRM does not take', 'token');
    expect.ok(/key|token/i.test(message), `the error says the CRM did not take the key: '${message}'`);
    expect.equal((await done(expect, rest(h, ADMIN), I.SourceList, {}, 'what Acme imports from')).connections.length, before, 'nothing is kept');
  },

  'platform.import.crm.ac13': async ({ h, expect }) => {
    const { token } = business(h);
    const birch = await connect(h, expect, token, BIRCH_ADMIN, 'Birch');
    const listed = await done(expect, rest(h, ADMIN), I.SourceList, {}, 'what is connected to Acme');
    expect.ok(!listed.connections.some((c) => c.id === birch.id), "Birch's connection is not listed in Acme");
    refused(expect, await call(rest(h, ADMIN), I.SourceStart, { connectionId: birch.id }), 'not_found', "starting an import with Birch's connection");
  },
  'platform.import.crm.ac14': async ({ h, expect }) => {
    const cyEmail = `${unique('cy')}@example.com`;
    const cy = await done(expect, rest(h, ADMIN), C.ContactCreate, { firstName: 'Cy', lastName: 'Young', email: cyEmail }, 'Acme holds Cy');
    const theirCy = person(unique('c'), 'Cy', 'Young', cyEmail);
    const ada = person(unique('c'), 'Ada', 'Lovelace', `${unique('ada')}@example.com`);
    const company = { kind: 'company', id: unique('co'), name: unique('Northwind'), domain: null, phone: null, email: null, address: null, fields: {}, ownerId: null };
    const sales = { id: unique('p'), name: unique('Sales'), stages: [{ id: unique('s'), name: 'New' }] };
    const dealName = unique('Ada deal');
    const deal = { kind: 'opportunity', id: unique('o'), name: dealName, pipelineId: sales.id, stageId: sales.stages[0]?.id ?? '', status: 'open', value: 100, currency: 'USD', contactId: ada.id, companyId: company.id, ownerId: null, closeDate: null, fields: {}, createdAt: null };
    const body = `A note on Cy ${unique('n')}`;
    const title = `A task about Cy ${unique('t')}`;
    const note = { kind: 'note', id: unique('note'), body, about: [{ kind: 'contact', id: theirCy.id }], ownerId: null, at: null };
    const task = { kind: 'task', id: unique('task'), title, body: null, dueAt: null, done: false, ownerId: null, about: [{ kind: 'contact', id: theirCy.id }] };
    const { token } = business(h, { companies: [company], contacts: [ada, theirCy], pipelines: [sales], opportunities: [deal], notes: [note], tasks: [task] });
    const connection = await connect(h, expect, token);
    const run = await imported(h, expect, connection.id);
    await h.clock.advance(86_400_000);
    const mails = h.fakes.email.sent.length;
    await done(expect, rest(h, ADMIN), I.ImportRemove, { id: run.id }, 'removing the import as a batch, a day on');
    const live = rest(h, ADMIN);
    const byName = (value: string) => ({ field: 'name', op: 'is' as const, value });
    expect.equal((await withEmail(h, expect, ada.email)).length, 0, 'the Contact it made goes');
    const trashedAda = await done(expect, live, C.ContactList, { filter: { field: 'email', op: 'is', value: ada.email }, trash: true, limit: 5 }, 'the trash');
    expect.equal(trashedAda.contacts.length, 1, 'to the trash');
    expect.equal(
      [(await done(expect, live, CO.CompanyList, { filter: byName(company.name), limit: 5 }, 'Companies')).companies.length, (await done(expect, live, CO.CompanyList, { filter: byName(company.name), trash: true, limit: 5 }, 'trashed Companies')).companies.length],
      [0, 1],
      'the Company it made goes to the trash',
    );
    expect.equal(
      [(await done(expect, live, O.OpportunityList, { filter: byName(dealName), limit: 5 }, 'Opportunities')).opportunities.length, (await done(expect, live, O.OpportunityList, { filter: byName(dealName), trash: true, limit: 5 }, 'trashed Opportunities')).opportunities.length],
      [0, 1],
      'the Opportunity it made goes to the trash',
    );
    expect.equal(
      [(await done(expect, live, O.PipelineList, {}, 'pipelines')).pipelines.some((p) => p.name === sales.name), (await done(expect, live, O.PipelineList, { trash: true }, 'trashed pipelines')).pipelines.some((p) => p.name === sales.name)],
      [false, true],
      'the pipeline it made goes to the trash',
    );
    expect.equal((await withEmail(h, expect, cyEmail)).map((c) => c.id), [cy.id], 'Cy, whom it matched, stays');
    const page = await done(expect, live, R.TimelineList, { recordId: cy.id, limit: 50 }, "Cy's page");
    expect.ok(!page.entries.some((e) => e.type === 'note' && e.summary.includes(body)), "the note it made is gone from Cy's page");
    expect.equal(
      [(await done(expect, live, T.TaskList, { filter: { field: 'title', op: 'is', value: title }, limit: 5 }, 'Tasks')).tasks.length, (await done(expect, live, T.TaskList, { filter: { field: 'title', op: 'is', value: title }, trash: true, limit: 5 }, 'trashed Tasks')).tasks.length],
      [0, 1],
      'the task it made goes to the trash',
    );
    expect.equal(h.fakes.email.sent.length - mails, 0, 'and nothing is sent');
  },
} satisfies Bindings;

export const failing: Bindings = {};
