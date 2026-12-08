// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import { acmeAndBirch, granted, isRecord, said, type Called, type Wire } from '../_support/mcp-wire.ts';
import { TEXTED_TOOLS, freshPhone, texted } from '../_support/messaging.ts';
import { sub } from '../_support/platform.ts';
import { C, OWNER, ada, done, ident, rest } from '../_support/steps.ts';

const GRANT = ['grants.create'] as const;

export const uses: BindingFile['uses'] = {
  'platform.mcp.plain-inputs.ac1': [...GRANT, 'pipelines.create', 'contacts.create', 'opportunities.create'],
  'platform.mcp.plain-inputs.ac2': [...GRANT],
  'platform.mcp.plain-inputs.ac3': [...GRANT, 'clients.get', 'contacts.create'],
  'platform.mcp.plain-inputs.ac4': [...GRANT],
  'platform.mcp.plain-inputs.ac5': [...GRANT, 'clients.list', 'contacts.create', 'contacts.list'],
  'platform.mcp.plain-inputs.ac6': [...GRANT, 'contacts.create', 'conversations.list', 'conversations.get', 'conversations.messages.list'],
  'platform.mcp.plain-inputs.ac7': [...GRANT, ...TEXTED_TOOLS, 'contacts.create', 'conversations.get'],
  'platform.mcp.plain-inputs.ac8': [...GRANT],
  'platform.mcp.plain-inputs.ac9': [...GRANT, 'workflows.list', 'records.owner.set'],
  'platform.mcp.plain-inputs.ac10': [...GRANT, 'clients.list', 'contacts.create', 'contacts.list'],
};

const acmeOnly = (h: Harness, expect: Expect) => granted(h, expect, OWNER, { subAccountIds: [sub(h, 'Acme')], access: 'full' }, null);

async function ok(expect: Expect, wire: Wire, name: string, args: Record<string, unknown>, what: string): Promise<Record<string, unknown>> {
  const out = await wire.tool(name, args);
  expect.ok(out.ok, `${what} (${said(out)})`);
  return out.structured;
}

const change = (expect: Expect, wire: Wire, name: string, args: Record<string, unknown>, what: string) => ok(expect, wire, name, { ...args, operation_id: randomUUID() }, what);

const runWrite = (expect: Expect, wire: Wire, action: string, input: Record<string, unknown>, what: string) =>
  ok(expect, wire, 'actions_run_write', { action, input, operation_id: randomUUID() }, what);

const listIn = (data: Record<string, unknown>, key: string): Record<string, unknown>[] => {
  const value = data[key];
  return Array.isArray(value) ? value.filter(isRecord) : [];
};

const idOf = (data: Record<string, unknown>, what: string): string => {
  const id = data['id'];
  if (typeof id !== 'string') throw new Error(`${what}: no id in ${JSON.stringify(data).slice(0, 300)}`);
  return id;
};

const words = (c: Called) => `${c.text} ${c.error?.message ?? ''} ${c.next ?? ''}`;

async function contact(expect: Expect, wire: Wire, values: Record<string, unknown>, place?: string): Promise<string> {
  const made = await change(expect, wire, 'contacts_create', { ...values, ...(place === undefined ? {} : { sub_account: place }) }, `adding ${String(values['firstName'])} ${String(values['lastName'] ?? '')}${place === undefined ? '' : ` in ${place}`}`);
  return idOf(made, 'the new Contact');
}

export default {
  'platform.mcp.plain-inputs.ac1': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const pipeline = await runWrite(expect, wire, 'pipelines_create', { name: 'Kitchen remodels', stages: [{ name: 'Quoted' }, { name: 'Booked' }] }, 'adding a pipeline');
    const pipelineId = idOf(pipeline, 'the pipeline');
    const stageId = idOf(listIn(pipeline, 'stages')[0] ?? {}, "the pipeline's first stage");
    const deals = [
      { name: 'Collins kitchen refit', amount: 3000, firstName: 'Maya', lastName: 'Collins' },
      { name: 'Shah kitchen extension', amount: 5000, firstName: 'Priya', lastName: 'Shah' },
      { name: 'Moreno open-plan kitchen', amount: 8000, firstName: 'Ada', lastName: 'Moreno' },
    ];
    for (const deal of deals) {
      const contactId = await contact(expect, wire, { firstName: deal.firstName, lastName: deal.lastName, email: ident(h, `${deal.firstName.toLowerCase()}.${deal.lastName.toLowerCase()}@example.com`) });
      const made = await change(expect, wire, 'opportunities_create', { name: deal.name, pipelineId, stageId, contactId, value: { amount: deal.amount } }, `adding '${deal.name}' worth ${deal.amount} dollars`);
      const value = isRecord(made['value']) ? made['value'] : {};
      expect.equal(value['amountMicros'], deal.amount * 1_000_000, `'${deal.name}' is worth ${deal.amount} dollars`);
    }
    const worthMore = async (value: unknown, what: string): Promise<string[]> => {
      const out = await ok(expect, wire, 'opportunities_list', { pipelineId, filter: { field: 'value', op: 'more_than', value }, limit: 50 }, `listing Opportunities worth more than ${what}`);
      return listIn(out, 'opportunities').map((o) => String(o['name'])).sort();
    };
    expect.equal(await worthMore({ amount: 5000 }, 'an amount of 5000'), ['Moreno open-plan kitchen'], 'more than an amount of 5000 is the one worth 8,000');
    expect.equal(await worthMore({ amountMicros: 5_000_000_000 }, '5000000000 millionths named as such'), ['Moreno open-plan kitchen'], 'more than 5000000000 millionths named as such is the one worth 8,000');
    for (const plain of [5_000_000_000, 5000]) {
      const out = await wire.tool('opportunities_list', { pipelineId, filter: { field: 'value', op: 'more_than', value: plain }, limit: 50 });
      expect.ok(!out.ok && out.error?.code === 'invalid_input', `the plain number ${plain} is refused (${said(out)})`);
      const words = `${out.text} ${out.error?.message ?? ''} ${out.next ?? ''}`;
      expect.ok(/amount/i.test(words) && /millionth|amountMicros|micro/i.test(words), `saying to write it as an amount or in millionths (${words})`);
    }
  },

  'platform.mcp.plain-inputs.ac2': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const instant = '2027-03-02T16:17:00.000Z';
    const written = [
      { title: 'Call Maya Collins about the kitchen quote', dueAt: '2027-03-02T09:17:00-07:00' },
      { title: 'Send Priya the bathroom drawings', dueAt: '2027-03-02T21:47:00+05:30' },
      { title: "Confirm Ada's site visit", dueAt: '2027-03-02T16:17:00Z' },
    ];
    const ids: string[] = [];
    for (const task of written) {
      const made = await change(expect, wire, 'tasks_create', task, `adding '${task.title}' due ${task.dueAt}`);
      expect.equal(new Date(String(made['dueAt'])).toISOString(), instant, `'${task.title}' (${task.dueAt}) is due at ${instant}`);
      ids.push(idOf(made, task.title));
    }
    const found = await ok(expect, wire, 'tasks_list', { dueFrom: '2027-03-02T17:17:00+01:00', dueTo: '2027-03-02T17:18:00+01:00', limit: 100 }, 'listing Tasks due from that instant written with +01:00');
    const tasks = listIn(found, 'tasks');
    for (const [i, id] of ids.entries()) {
      const task = tasks.find((t) => t['id'] === id);
      expect.ok(task !== undefined, `'${written[i]?.title}' is found (${JSON.stringify(tasks.map((t) => [t['title'], t['dueAt']]))})`);
      expect.equal(new Date(String(task?.['dueAt'])).toISOString(), instant, `'${written[i]?.title}' is listed due at ${instant}`);
    }
  },

  'platform.mcp.plain-inputs.ac3': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const acme = await ok(expect, wire, 'actions_run_read', { action: 'clients_get', input: { id: sub(h, 'Acme') } }, "reading Acme's details");
    expect.equal(acme['currency'], 'USD', "Acme's currency is US dollars");
    const bob = await contact(expect, wire, { firstName: 'Bob', lastName: 'Mercer', email: ident(h, 'bob.mercer@example.com') });
    const invoice = await change(expect, wire, 'payments_invoices_create', { contactId: bob, lines: [{ description: 'Monthly website care', quantity: 1, unitAmount: { amount: 250 } }] }, 'drafting an invoice with a line of 250 and no currency');
    const [line] = listIn(invoice, 'lines');
    const unit = isRecord(line?.['unitAmount']) ? line['unitAmount'] : {};
    expect.equal([unit['amountMicros'], unit['currency']], [250_000_000, 'USD'], `the line is 250 US dollars (${JSON.stringify(line)})`);
    expect.equal(invoice['currency'], 'USD', 'and the invoice is in US dollars');
  },

  'platform.mcp.plain-inputs.ac4': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const out = await wire.tool('tasks_create', { dueAt: 'next Tuesday at noon', operation_id: randomUUID() });
    expect.ok(!out.ok && out.error?.code === 'invalid_input', `a Task with no title and a due time that is not a time is refused (${said(out)})`);
    const told = words(out);
    for (const field of ['title', 'dueAt']) {
      const reason = new RegExp(`\\b${field}: [^;]{4,}`).exec(told);
      expect.ok(reason !== null, `the refusal's words name ${field} and why (${told})`);
    }
  },

  'platform.mcp.plain-inputs.ac5': async ({ h, expect }) => {
    const { wire } = await acmeAndBirch(h, expect);
    const email = ident(h, 'priya.shah@example.com');
    const out = await wire.tool('contacts_create', { sub_account: 'all', firstName: 'Priya', lastName: 'Shah', email, operation_id: randomUUID() });
    expect.ok(!out.ok && out.error?.code === 'invalid_input', `adding a Contact in every Sub-account at once is refused (${said(out)})`);
    expect.ok(/\bsub_account\b/.test(words(out)), `the refusal names the Sub-account field (${words(out)})`);
    for (const place of ['Acme', 'Birch']) {
      const found = await ok(expect, wire, 'contacts_list', { sub_account: place, filter: { field: 'email', op: 'is', value: email } }, `looking for Priya in ${place}`);
      expect.equal(listIn(found, 'contacts').length, 0, `no Contact was added in ${place}`);
    }
  },

  'platform.mcp.plain-inputs.ac6': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const phone = freshPhone();
    const email = ident(h, 'bob.mercer@example.com');
    const bob = await contact(expect, wire, { firstName: 'Bob', lastName: 'Mercer', email, phone });
    const before = await ok(expect, wire, 'conversations_list', { filter: { contactId: bob } }, "listing Bob's conversations");
    expect.equal(listIn(before, 'conversations').length, 0, 'Bob has no conversation yet');
    const texts = h.fakes.sms.sent.length;
    const mails = h.fakes.email.sent.length;
    const body = 'Hi Bob, your kitchen quote is ready. Shall I send it over today?';
    const saved = await runWrite(expect, wire, 'conversations_drafts_save', { contactId: bob, body }, 'saving a draft reply to Bob by his Contact');
    const conversationId = String(saved['conversationId']);
    const after = await ok(expect, wire, 'conversations_list', { filter: { contactId: bob } }, "listing Bob's conversations again");
    expect.equal(listIn(after, 'conversations').map((c) => c['id']), [conversationId], 'Bob now has one conversation, the one the draft is in');
    const opened = await ok(expect, wire, 'conversations_get', { id: conversationId, markRead: false }, "opening Bob's conversation");
    expect.equal(opened['contactId'], bob, 'the conversation is with Bob');
    const draft = isRecord(opened['draft']) ? opened['draft'] : {};
    expect.equal(draft['body'], body, 'it holds the draft');
    const read = await ok(expect, wire, 'conversations_messages_list', { conversationId }, "reading Bob's conversation");
    expect.equal(listIn(read, 'messages').length, 0, 'no message is in it');
    await h.engine?.settle();
    await h.dispatch?.settle();
    expect.equal(h.fakes.sms.sent.slice(texts).filter((m) => m.to === phone).length, 0, 'no text went to Bob');
    expect.equal(h.fakes.email.sent.slice(mails).filter((m) => m.to.includes(email)).length, 0, 'no email went to Bob');
  },

  'platform.mcp.plain-inputs.ac7': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const adaContact = await ada(h, expect);
    const { conversation } = await texted(h, expect, adaContact, 'Hi, is my kitchen quote ready yet?');
    const bob = await contact(expect, wire, { firstName: 'Bob', lastName: 'Mercer', email: ident(h, 'bob.mercer@example.com'), phone: freshPhone() });
    const out = await wire.tool('actions_run_write', {
      action: 'conversations_drafts_save',
      input: { conversationId: conversation.id, contactId: bob, body: 'Hi Bob, your quote is attached.' },
      operation_id: randomUUID(),
    });
    expect.ok(!out.ok, `a draft for Bob naming Ada's conversation is refused (${said(out)})`);
    const opened = await ok(expect, wire, 'conversations_get', { id: conversation.id, markRead: false }, "opening Ada's conversation");
    expect.equal(opened['contactId'], adaContact.id, "it is Ada's conversation");
    expect.equal(opened['draft'], undefined, `Ada's conversation holds no draft (${JSON.stringify(opened['draft'])})`);
    const bobs = await ok(expect, wire, 'conversations_list', { filter: { contactId: bob } }, "listing Bob's conversations");
    expect.equal(listIn(bobs, 'conversations').length, 0, 'and no conversation was made for Bob');
  },

  'platform.mcp.plain-inputs.ac8': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    const out = await ok(expect, wire, 'actions_run_read', { action: 'wallet_get', input: {} }, 'reading the Wallet in Acme');
    expect.equal(out['subAccountWallet'], undefined, `Acme has no Wallet of its own (${JSON.stringify(out['subAccountWallet'])})`);
    const note = typeof out['note'] === 'string' ? out['note'] : '';
    expect.ok(note.includes('Acme') && /Account Wallet/.test(note), `the answer says Acme's money is in the Account Wallet (${note || JSON.stringify(out).slice(0, 400)})`);
    expect.ok(/Account scope|whole Account/.test(note), `and how to read it (${note})`);
  },

  'platform.mcp.plain-inputs.ac9': async ({ h, expect }) => {
    const { wire } = await acmeOnly(h, expect);
    for (const [query, tool] of [
      ['which workflows are running', 'workflows_list'],
      ['make Priya the owner', 'records_owner_set'],
      ["draft a reply but don't send", 'conversations_drafts_save'],
    ] as const) {
      const out = await ok(expect, wire, 'actions_search', { query, limit: 5 }, `searching actions for '${query}'`);
      const names = listIn(out, 'actions').map((a) => String(a['name']));
      expect.equal(names[0], tool, `'${query}' finds ${tool} first (${names.join(', ')})`);
    }
  },

  'platform.mcp.plain-inputs.ac10': async ({ h, expect }) => {
    const both = await granted(h, expect, OWNER, { subAccountIds: [sub(h, 'Acme'), sub(h, 'Cedar')], access: 'full' }, null);
    const alone = await acmeOnly(h, expect);
    const email = ident(h, 'ada@example.com');
    const lovelace = { firstName: 'Ada', lastName: 'Lovelace', email };
    const ids: Record<string, string> = {};
    for (const place of ['Acme', 'Cedar']) ids[place] = await contact(expect, both.wire, lovelace, place);
    const birch = (await done(expect, rest(h, OWNER, 'Birch'), C.ContactCreate, lovelace, 'adding Ada Lovelace in Birch')).id;
    const named = { all: [{ field: 'firstName', op: 'is', value: 'Ada' }, { field: 'lastName', op: 'is', value: 'Lovelace' }] };

    const all = await both.wire.tool('contacts_list', { sub_account: 'all', filter: named });
    expect.ok(all.ok, `the Grant over Acme and Cedar lists Ada Lovelace in every Sub-account at once (${said(all)})`);
    const places = listIn(all.structured, 'sub_accounts');
    const placeName = (p: Record<string, unknown>) => (isRecord(p['sub_account']) ? String(p['sub_account']['name']) : '');
    expect.equal(places.map(placeName).sort(), ['Acme', 'Cedar'], `Acme and Cedar answer (${JSON.stringify(all.structured).slice(0, 400)})`);
    for (const place of ['Acme', 'Cedar']) {
      const answer = places.find((p) => placeName(p) === place) ?? {};
      expect.ok(listIn(answer, 'contacts').some((c) => c['id'] === ids[place]), `${place}'s Ada Lovelace comes back under ${place}`);
    }
    expect.ok(!all.text.includes(birch) && !JSON.stringify(all.structured).includes(birch), "Birch's Ada Lovelace is not in the first answer");
    expect.ok(!/"Birch"/.test(JSON.stringify(all.structured)), 'nor is Birch named in it');

    const one = await alone.wire.tool('contacts_list', { sub_account: 'all', filter: named });
    expect.ok(!one.ok, `the Grant over Acme alone is refused (${said(one)})`);
    expect.ok(/\bAcme\b/.test(words(one)), `naming Acme as its one Sub-account (${words(one)})`);
    expect.ok(!words(one).includes(birch) && !JSON.stringify(one.structured).includes(birch), "Birch's Ada Lovelace is not in the second answer");
  },
} satisfies Bindings;
