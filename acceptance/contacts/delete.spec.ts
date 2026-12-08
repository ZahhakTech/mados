// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  ident,
  ADMIN, BIRCH_ADMIN, C, ONE_TO_ONE, OWNER, R, ada, approvalOf, bob, call, clock, contactRights, done, forbidden, getContact, label, loggedBy, many, mentions, notFound, passTo, refused,
  rest, withRole,
} from '../_support/steps.ts';
import { MAIL_TOOLS, SMS_TOOLS, freshEmail, marketingEmail, person, sms, texted, unsubscribed } from './sends.ts';
import { fresh } from '../_support/messaging.ts';

async function inTrash(h: Harness, expect: Expect, id: string, who = OWNER, email = ident(h, 'ada@example.com')): Promise<boolean> {
  const trash = await done(expect, rest(h, who), C.ContactList, { trash: true, filter: { field: 'email', op: 'is', value: email }, limit: 500 }, 'the trash');
  return trash.contacts.some((c) => c.id === id && c.deletedAt !== null);
}

async function hits(h: Harness, expect: Expect, q: string): Promise<string[]> {
  return (await done(expect, rest(h, 'Sam'), C.SearchQuery, { q }, `searching ${q}`)).hits.map((x) => x.id);
}

export const uses: BindingFile['uses'] = {
  'contacts.delete.ac1': ['contacts.get', 'contacts.list', 'search.query'],
  'contacts.delete.ac2': ['contacts.get'],
  'contacts.delete.ac5': ['contacts.get', 'approvals.get'],
  'contacts.delete.ac6': ['contacts.get'],
  'contacts.delete.ac7': ['contacts.list', 'contacts.restore'],
  'contacts.restore.ac1': ['contacts.delete', 'contacts.get', 'contacts.list', 'search.query', 'records.notes.create', 'records.timeline.list', 'records.link-labels.list', 'records.link-labels.create', 'records.links.add', 'records.links.list'],
  'contacts.restore.ac2': ['contacts.delete', 'contacts.list'],
  'contacts.restore.ac3': ['contacts.delete', 'contacts.list', 'contacts.settings.update'],
  'contacts.restore.ac5': ['contacts.delete', 'contacts.list'],
  'contacts.delete.ac4': [...SMS_TOOLS],
  'contacts.restore.ac4': ['contacts.delete', ...MAIL_TOOLS],
};

export default {
  'contacts.delete.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const a = await ada(h, expect);
      await done(expect, d, C.ContactDelete, { id: a.id }, `deleting Ada over ${d.surface}`);
      await notFound(expect, d, a.id, 'Ada leaves the live Contacts');
      const live = await done(expect, d, C.ContactList, { filter: { field: 'email', op: 'is', value: ident(h, 'ada@example.com') }, limit: 500 }, 'the list');
      expect.ok(!live.contacts.some((c) => c.id === a.id), 'Ada leaves the list at once');
      expect.ok(!(await hits(h, expect, ident(h, 'ada@example.com'))).includes(a.id), 'and search');
      expect.ok(await inTrash(h, expect, a.id), 'Ada shows in the trash with her deletion date');
      await loggedBy(h, expect, a.id, 'Sam', 'the delete');
    }
  },
  'contacts.delete.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', { rights: contactRights(['delete']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.ContactDelete, { id: a.id }), `over ${d.surface}`);
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).deletedAt, null, 'Ada is unchanged');
  },
  'contacts.delete.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, C.ContactDelete, { id: a.id }, 'deleting Ada');
    expect.ok(await inTrash(h, expect, a.id, ADMIN), 'Ada is in the trash');
    await passTo(h, clock(h) + 31 * 86_400_000);
    expect.ok(!(await inTrash(h, expect, a.id, ADMIN)), '31 days on, she is gone from the trash');
    expect.refused(await call(admin, C.ContactRestore, { id: a.id }), 'not_found', 'and she cannot be restored');
    await notFound(expect, admin, a.id, 'nor read');
  },
  'contacts.delete.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactDelete, { id: a.id }, 'deleting Ada');
    expect.ok((await done(expect, sam, C.ContactDelete, { id: a.id }, 'deleting her again through REST')).deletedAt !== null, 'Ada stays in the trash');
  },
  'contacts.delete.ac5': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    for (const id of await many(h, expect, 100)) await done(expect, assistant, C.ContactDelete, { id }, 'one of 100 deletes');
    const a = await ada(h, expect);
    const approvalId = approvalOf(expect, await call(assistant, C.ContactDelete, { id: a.id }), 'the 101st delete in 30 days');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'it waits in the Approvals list');
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).deletedAt, null, 'Ada stays until someone approves');
  },
  'contacts.delete.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), C.ContactDelete, { id: a.id }), 'not_found', 'the Admin of Birch deletes Ada by id');
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).deletedAt, null, 'Ada is unchanged');
  },
  'contacts.delete.ac4': async ({ h, expect }) => {
    const a = await person(h, expect);
    await texted(h, expect, a, 'STOP');
    await done(expect, rest(h, 'Sam'), C.ContactDelete, { id: a.id }, 'deleting Ada');
    const again = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', lastName: 'Again', phone: a.phone ?? '' }, "adding a new Contact with Ada's phone");
    const mark = h.fakes.sms.sent.length;
    const text = await sms(h, expect, again.id, fresh('Welcome back'));
    expect.equal(text.status, 'blocked', `the SMS is blocked by the same opt-out: ${text.statusDetail ?? ''}`);
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the SMS provider');
  },
  'contacts.restore.ac4': async ({ h, expect }) => {
    const email = freshEmail();
    const a = await ada(h, expect, { email });
    await done(expect, rest(h, 'Sam'), C.ContactDelete, { id: a.id }, 'deleting Ada');
    await unsubscribed(h, expect, email);
    await done(expect, rest(h, 'Sam'), C.ContactRestore, { id: a.id }, 'restoring Ada');
    const mail = await marketingEmail(h, expect, a.id);
    expect.equal(mail.status, 'blocked', `marketing email to Ada stays blocked: ${mail.statusDetail ?? ''}`);
  },
  'contacts.restore.ac1': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const b = await bob(h, expect);
    const a = await ada(h, expect, { tags: ['vip', 'expo'] });
    const note = await done(expect, sam, R.NoteCreate, { recordIds: [a.id], body: 'Keep me' }, 'a note');
    const spouse = await label(h, expect, 'spouse', ONE_TO_ONE);
    await done(expect, sam, R.LinkAdd, { fromId: a.id, toId: b.id, labelId: spouse.id }, 'a link to Bob');
    await done(expect, sam, C.ContactDelete, { id: a.id }, 'deleting Ada');
    await done(expect, sam, C.ContactRestore, { id: a.id }, 'restoring her');
    await loggedBy(h, expect, a.id, 'Sam', 'the restore');
    const back = await getContact(expect, sam, a.id, 'Ada is back');
    expect.equal(back.tags.map((t) => t.name).sort(), ['expo', 'vip'], 'with her tags');
    expect.ok((await done(expect, sam, R.TimelineList, { recordId: a.id, types: ['note'] }, 'her timeline')).entries.some((e) => e.refId === note.id), 'her note');
    expect.ok((await done(expect, sam, R.LinkList, { recordId: a.id }, 'her links')).links.some((l) => l.other.id === b.id), 'and her link');
    expect.ok((await hits(h, expect, ident(h, 'ada@example.com'))).includes(a.id), 'Ada is back in search');
  },
  'contacts.restore.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactDelete, { id: a.id }, 'deleting Ada');
    await withRole(h, 'Kim', { rights: contactRights(['delete']) }, async () => {
      const kim = rest(h, 'Kim');
      forbidden(expect, await call(kim, C.ContactList, { trash: true }), 'opening the trash');
      forbidden(expect, await call(kim, C.ContactRestore, { id: a.id }), 'restoring Ada through REST');
    });
    expect.ok(await inTrash(h, expect, a.id), 'Ada stays in the trash');
  },
  'contacts.restore.ac3': async ({ h, expect }) => {
    const email = `ada.${Date.now().toString(36)}@example.com`;
    const a = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email }, 'adding Ada');
    const admin = rest(h, ADMIN);
    await done(expect, admin, C.SettingsUpdate, { duplicates: 'not-allowed' }, 'duplicates are not allowed');
    try {
      await done(expect, rest(h, 'Sam'), C.ContactDelete, { id: a.id }, 'deleting Ada');
      const live = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', lastName: 'Byron', email }, 'a new Contact with her email');
      const message = refused(expect, await call(rest(h, 'Sam'), C.ContactRestore, { id: a.id }), 'invalid_input', 'restoring Ada', 'id');
      mentions(expect, message, [live.id], 'the error names the live Contact');
      expect.ok(await inTrash(h, expect, a.id, OWNER, email), 'Ada stays in the trash');
    } finally {
      await done(expect, admin, C.SettingsUpdate, { duplicates: 'allowed' }, 'duplicates allowed again for later steps');
    }
  },
  'contacts.restore.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactDelete, { id: a.id }, 'deleting Ada');
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), C.ContactRestore, { id: a.id }), 'not_found', 'the Admin of Birch restores Ada by id');
    expect.ok(await inTrash(h, expect, a.id), "Ada stays in Acme's trash");
  },
} satisfies Bindings;
