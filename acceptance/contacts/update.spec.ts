// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ident,
  C, HIDES_BUDGET, OWNER, PDF, R, VIEW_ONLY, ada, call, poll, checkLink, done, entries, field, forbidden, getContact, lastEntry, loggedBy, mentions, refused, rest, undoLast,
  unknownField, withRole,
} from '../_support/steps.ts';
import { AGENT_TURN_TOOLS, agentTries, keptFromAgent, liveAgent } from '../records/principals.ts';
import { loggedByAgent } from '../_support/live-agents.ts';

export const uses: BindingFile['uses'] = {
  'contacts.update.ac9': [...AGENT_TURN_TOOLS, 'contacts.update'],
  'contacts.update.ac1': ['contacts.get'],
  'contacts.update.ac2': ['contacts.get'],
  'contacts.update.ac3': ['contacts.get', 'custom-fields.list', 'custom-fields.create'],
  'contacts.update.ac4': ['contacts.get'],
  'contacts.update.ac5': ['contacts.get'],
  'contacts.update.ac6': ['contacts.get', 'activity-log.undo'],
  'contacts.update.ac7': ['contacts.get', 'activity-log.undo'],
  'contacts.update.ac8': ['contacts.get', 'contacts.list', 'records.files.upload', 'records.files.link'],
  'contacts.type.set.ac1': ['contacts.get', 'contacts.list'],
  'contacts.type.set.ac2': ['contacts.get'],
  'contacts.type.set.ac3': ['contacts.get'],
  'contacts.type.set.ac4': ['contacts.get', 'activity-log.undo'],
};


export default {
  'contacts.update.ac10': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const agent = liveAgent(h, ['contacts.get', 'contacts.update']);
    keptFromAgent(expect, await call(agent.driver, C.ContactUpdate, { id: a.id, email: 'ada.new@example.com' }), [], "the Live AI agent changing Ada's stored email");
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).email, a.email, "Ada's stored email is unchanged");
  },
  'contacts.update.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      const saved = await done(expect, d, C.ContactUpdate, { id: a.id, email: 'ada.l@example.com', dateOfBirth: '1990-12-10' }, `changing her email and birthday over ${d.surface}`);
      expect.equal([saved.email, saved.dateOfBirth], ['ada.l@example.com', '1990-12-10'], 'both values show at once');
      const last = await loggedBy(h, expect, a.id, 'Sam', 'the save');
      const line = JSON.stringify(last.lines);
      expect.ok(last.lines.length === 1 && line.includes(ident(h, 'ada@example.com')) && line.includes('ada.l@example.com') && line.includes('1990-12-10'), 'one Activity log entry holds the before and after values');
    }
  },
  'contacts.update.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.ContactUpdate, { id: a.id, email: 'other@example.com' }), `over ${d.surface}`);
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).email, ident(h, 'ada@example.com'), 'Ada is unchanged');
  },
  'contacts.update.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 700 } });
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      unknownField(expect, await call(rest(h, 'Kim'), C.ContactUpdate, { id: a.id, fields: { budget: 1 } }), 'fields.budget', 'setting Budget through REST');
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).fields['budget'], 700, 'the stored Budget is unchanged');
  },
  'contacts.update.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Kim'), C.ContactUpdate, { id: a.id, version: a.version, city: 'Lyon' }, 'another User saves a newer version');
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactUpdate, { id: a.id, version: a.version, city: 'Paris' }), 'invalid_input', 'saving from the older version', 'version');
    mentions(expect, message, ['Lyon'], 'the conflict shows the newer values');
    const now = await getContact(expect, rest(h, 'Sam'), a.id);
    expect.equal([now.city, now.version], ['Lyon', a.version + 1], 'the newer version stays');
  },
  'contacts.update.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    refused(expect, await call(rest(h, 'Sam'), C.ContactUpdate, { id: a.id, email: 'ada@' }), 'invalid_input', "setting the email to 'ada@'", 'email');
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).email, ident(h, 'ada@example.com'), 'nothing is written');
  },
  'contacts.update.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactUpdate, { id: a.id, phone: '+12025550177' }, 'changing her phone');
    await undoLast(h, expect, sam, a.id, 'undoing');
    expect.equal((await getContact(expect, sam, a.id)).phone, ident(h, '+12025550143'), 'the old phone returns');
    await undoLast(h, expect, sam, a.id, 'undoing the undo');
    expect.equal((await getContact(expect, sam, a.id)).phone, '+12025550177', 'the undo can itself be undone');
  },
  'contacts.update.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactUpdate, { id: a.id, phone: '+12025550177' }, 'Sam changes her phone');
    const mine = await lastEntry(h, a.id);
    await done(expect, rest(h, 'Kim'), C.ContactUpdate, { id: a.id, phone: '+12025550188' }, 'another User changes it again');
    const logged = (await entries(h, a.id)).length;
    const message = refused(expect, await call(sam, R.ActivityUndo, { entryId: mine.id }), 'invalid_input', 'undoing the older change', 'entryId');
    mentions(expect, message, ['+12025550188'], 'a conflict shows the newer phone');
    expect.equal((await getContact(expect, sam, a.id)).phone, '+12025550188', 'it stays');
    expect.equal((await entries(h, a.id)).length, logged, 'nothing is written');
  },
  'contacts.update.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    const photo = await done(expect, sam, R.FileUpload, { recordId: a.id, name: 'ada.pdf', contentType: 'application/pdf', contentBase64: PDF }, 'uploading a photo');
    await done(expect, sam, C.ContactUpdate, { id: a.id, photoFileId: photo.id }, 'setting it as her photo');
    expect.equal((await getContact(expect, sam, a.id)).photoFileId, photo.id, 'the photo shows in her header');
    const row = (await done(expect, sam, C.ContactList, { filter: { field: 'email', op: 'is', value: ident(h, 'ada@example.com') }, limit: 500 }, 'the list')).contacts.find((c) => c.id === a.id);
    expect.equal(row?.photoFileId, photo.id, 'and in the list');
    await checkLink(h, expect, await done(expect, sam, R.FileLink, { fileId: photo.id }, 'a link to the photo'), 'the photo');
  },
  'contacts.type.set.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      expect.equal(a.type, 'lead', 'Ada starts as a lead');
      expect.equal((await done(expect, d, C.ContactUpdate, { id: a.id, type: 'customer' }, `setting customer over ${d.surface}`)).type, 'customer', 'Ada shows as a customer');
      const customers = await done(expect, d, C.ContactList, { filter: { field: 'type', op: 'is', value: 'customer' }, limit: 500 }, 'a list filtered to customers');
      expect.ok(customers.contacts.some((c) => c.id === a.id), 'it includes her');
    }
  },
  'contacts.type.set.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), C.ContactUpdate, { id: a.id, type: 'customer' }), 'setting customer');
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).type, 'lead', 'Ada is unchanged');
  },
  'contacts.type.set.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const message = refused(expect, await rest(h, 'Sam').call(C.ContactUpdate.name, { id: a.id, type: 'vip' }), 'invalid_input', "setting 'vip' through REST", 'type');
    mentions(expect, message, ['lead', 'customer'], 'the error lists the allowed types');
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).type, 'lead', 'nothing is written');
  },
  'contacts.type.set.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactUpdate, { id: a.id, type: 'customer' }, 'setting customer');
    await undoLast(h, expect, sam, a.id, 'undoing');
    expect.equal((await getContact(expect, sam, a.id)).type, 'lead', "Ada's type is lead again");
  },
  'contacts.update.ac9': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const company = `Lovelace Engines ${Date.now().toString(36)}`;
    const { agentId, outcome } = await agentTries(h, expect, { tools: ['conversations.send', 'contacts.update'], settableFields: ['companyName'] }, a, `My company is ${company}.`, 'contacts.update', { id: a.id, companyName: company }, 'Ada gives her company name in the chat');
    expect.equal(outcome, 'done', "the agent's update goes through");
    await poll(async () => ((await done(expect, rest(h, 'Acme Admin'), C.ContactGet, { id: a.id }, 'reading Ada')).companyName === company ? true : null), 'the company name field is updated');
    await loggedByAgent(h, expect, a.id, agentId, 'the update');
  },
} satisfies Bindings;
