// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import { mcpDriver } from '../../tests/src/drivers.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  typedPhone,
  typedEmail,
  ident,
  ADMIN, BIRCH_ADMIN, C, loadIn, MISSING, OWNER, VIEW_ONLY, ada, bob, call, contactRights, done, forbidden, getContact, lastEntry, loggedBy, mentions, notFound, refused, rest,
  shaped, undoLast, userId, withRole,
} from '../_support/steps.ts';
import { P, developerApp, install, loggedAs, scopedKey } from '../_support/platform.ts';

async function withEmail(h: Harness, expect: Expect, email: string, subAccount = 'Acme'): Promise<number> {
  return (await done(expect, rest(h, OWNER, subAccount), C.ContactList, { filter: { field: 'email', op: 'is', value: email }, limit: 1 }, `counting ${email}`)).count;
}

let n = 0;
function unique(): { email: (local: string) => string; phone: string } {
  const tag = `${Date.now().toString(36)}${(n++).toString(36)}`;
  const digits = String((Date.now() * 7 + n * 131) % 10_000).padStart(4, '0');
  return { email: (local) => `${local}.${tag}@example.com`, phone: `+1202555${digits}` };
}

async function upsertApp(h: Harness, expect: Expect) {
  const key = await scopedKey(h, expect, { contacts: ['view', 'create', 'edit'] });
  return { key, cli: h.app({ id: key.key.id, secret: key.secret }, { subAccount: 'Acme' }).driver('cli') };
}

async function search(h: Harness, expect: Expect, q: string): Promise<string[]> {
  return (await done(expect, rest(h, 'Sam'), C.SearchQuery, { q }, `searching ${q}`)).hits.map((hit) => hit.id);
}

export const uses: BindingFile['uses'] = {
  'contacts.create.ac1': ['contacts.list', 'contacts.get'],
  'contacts.create.ac2': ['contacts.list'],
  'contacts.create.ac3': ['contacts.list'],
  'contacts.create.ac4': ['contacts.list'],
  'contacts.create.ac5': ['contacts.get'],
  'contacts.create.ac6': ['contacts.list'],
  'contacts.create.ac7': ['contacts.list'],
  'contacts.create.ac8': ['contacts.get', 'contacts.list', 'activity-log.undo'],
  'contacts.phone-email.manage.ac1': ['contacts.create', 'contacts.get', 'search.query'],
  'contacts.phone-email.manage.ac2': ['contacts.create', 'contacts.get'],
  'contacts.phone-email.manage.ac3': ['contacts.create', 'contacts.get'],
  'contacts.phone-email.manage.ac4': ['contacts.create', 'contacts.get', 'contacts.settings.update'],
  'contacts.phone-email.manage.ac5': ['contacts.create', 'contacts.get'],
  'contacts.phone-email.manage.ac6': ['contacts.create', 'contacts.get'],
  'contacts.upsert.ac1': ['keys.create', 'contacts.create', 'contacts.get', 'contacts.list'],
  'contacts.upsert.ac2': ['keys.create', 'contacts.list'],
  'contacts.upsert.ac3': ['keys.create', 'contacts.create', 'contacts.get', 'contacts.settings.update'],
  'contacts.upsert.ac4': ['developer-apps.create', 'apps.install', 'apps.uninstall', 'contacts.list'],
  'contacts.upsert.ac5': ['keys.create', 'contacts.list'],
  'contacts.upsert.ac6': ['keys.create', 'contacts.create', 'contacts.get'],
};

export const pending: BindingFile['pending'] = {
  'contacts.create.ac9': loadIn('crm.test.ts'),
};

export default {
  'contacts.create.ac1': async ({ h, expect }) => {
    for (const d of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      const added = await done(expect, d, C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: typedEmail(ident(h, 'ada@example.com')), phone: typedPhone(ident(h, '+12025550143')) }, `adding Ada over ${d.surface}`);
      expect.equal([added.email, added.phone], [ident(h, 'ada@example.com'), ident(h, '+12025550143')], 'Ada exists with her email and phone normalised');
      const top = await done(expect, d, C.ContactList, { sort: [{ field: 'createdAt', direction: 'desc' }], limit: 1 }, 'the list, newest first');
      expect.equal(top.contacts[0]?.id, added.id, 'Ada shows at the top of the list');
      await loggedBy(h, expect, added.id, 'Sam', 'adding Ada');
      expect.equal((await lastEntry(h, added.id)).lines.length, 1, 'in one Activity log entry');
    }
  },
  'contacts.create.ac2': async ({ h, expect }) => {
    const before = await withEmail(h, expect, ident(h, 'ada@example.com'));
    await withRole(h, 'Kim', { rights: contactRights(['create']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.ContactCreate, { firstName: 'Ada', email: ident(h, 'ada@example.com') }), `over ${d.surface}`);
    });
    expect.equal(await withEmail(h, expect, ident(h, 'ada@example.com')), before, 'nothing is written');
  },
  'contacts.create.ac3': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting')).count;
    const made = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Nobody' }, 'a Contact with a name only');
    expect.equal(made.firstName, 'Nobody', 'it is added with its name alone');
    expect.equal((await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting')).count, before + 1, 'one Contact is added');
  },
  'contacts.create.ac4': async ({ h, expect }) => {
    const before = (await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting')).count;
    const message = refused(expect, await call(rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', phone: '12345' }), 'invalid_input', 'phone 12345', 'phone');
    mentions(expect, message, ['valid'], 'it says the number is not valid');
    expect.equal((await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting')).count, before, 'nothing is written');
  },
  'contacts.create.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const [found, missing] = [await call(birch, C.ContactGet, { id: a.id }), await call(birch, C.ContactGet, { id: MISSING })];
    expect.refused(found, 'not_found', 'the Admin of Birch fetches Ada');
    expect.equal(found, missing, 'exactly as for an id that never existed');
  },
  'contacts.create.ac6': async ({ h, expect }) => {
    const assistant = h.assistant('Sam', { subAccount: 'Acme' });
    const before = await withEmail(h, expect, ident(h, 'ada@example.com'));
    const operationId = randomUUID();
    const outcome = await call(assistant.driver('mcp'), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') }, { operationId, loseFirstReply: true });
    const added = shaped(expect, C.ContactCreate, outcome, 'the retry with the same operation_id');
    expect.ok(outcome.ok && outcome.operation?.replayed === true, 'the retry returns the saved result');
    expect.equal(await withEmail(h, expect, ident(h, 'ada@example.com')), before + 1, 'one Contact exists');
    const last = await lastEntry(h, added.id);
    expect.equal([last.principalKind, last.principalId, last.onBehalfOf], ['connected-assistant', assistant.grant.id, userId(h, 'Sam')], 'the Activity log names the assistant and the User who gave the Grant');
  },
  'contacts.create.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const birch = h.assistant('Admin of Harbor', { subAccount: 'Birch' });
    const asIfAcme = mcpDriver({ registry: h.registry, client: h.client, fetch: h.fetch, host: birch.host, subAccountId: h.world.subAccount('Acme').id, token: () => birch.token('mcp') });
    const before = await withEmail(h, expect, 'grant@example.com');
    const outcome = await call(asIfAcme, C.ContactCreate, { firstName: 'Ada', email: 'grant@example.com' });
    expect.equal(await withEmail(h, expect, 'grant@example.com'), before, `nothing is written in Acme: ${JSON.stringify(outcome)}`);
    expect.refused(await call(asIfAcme, C.ContactGet, { id: a.id }), 'not_found', 'an Acme Contact is refused to it');
  },
  'contacts.create.ac8': async ({ h, expect }) => {
    const sam = rest(h, 'Sam');
    const added = await done(expect, sam, C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email: ident(h, 'ada@example.com') }, 'adding Ada');
    await undoLast(h, expect, sam, added.id, 'undoing');
    await notFound(expect, sam, added.id, 'Ada leaves the live Contacts');
    const trash = await done(expect, sam, C.ContactList, { trash: true, filter: { field: 'email', op: 'is', value: ident(h, 'ada@example.com') }, limit: 500 }, 'the trash');
    expect.ok(trash.contacts.some((c) => c.id === added.id), 'Ada moves to the trash');
  },
  'contacts.phone-email.manage.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const saved = await done(
      expect,
      rest(h, 'Sam'),
      C.ContactUpdate,
      {
        id: a.id,
        emails: [{ value: ident(h, 'ada@example.com'), primary: true }, { value: 'Ada.Work@Example.com', label: 'work' }],
        phones: [{ value: ident(h, '+12025550143'), primary: true }, { value: '(202) 555-0177', label: 'mobile' }],
      },
      'adding a work email and a mobile phone',
    );
    expect.ok(saved.emails.some((e) => e.value === 'ada.work@example.com' && e.label === 'work'), 'the work email is stored normalised with its label');
    expect.ok(saved.phones.some((p) => p.value === '+12025550177' && p.label === 'mobile'), 'the mobile phone is stored normalised with its label');
    expect.ok((await search(h, expect, 'ada.work@example.com')).includes(a.id), 'searching the work email finds Ada');
    expect.ok((await search(h, expect, '202-555-0177')).includes(a.id), 'searching the mobile phone finds Ada');
  },
  'contacts.phone-email.manage.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactUpdate, { id: a.id, emails: [{ value: ident(h, 'ada@example.com'), primary: true }, { value: 'ada.work@example.com', label: 'work' }] }, 'two emails');
    const saved = await done(expect, sam, C.ContactUpdate, { id: a.id, emails: [{ value: ident(h, 'ada@example.com') }, { value: 'ada.work@example.com', label: 'work', primary: true }] }, 'making the work email primary');
    expect.equal([saved.email, saved.emails.map((e) => [e.value, e.primary])], ['ada.work@example.com', [[ident(h, 'ada@example.com'), false], ['ada.work@example.com', true]]], 'the work email is primary, the other stays');
    await loggedBy(h, expect, a.id, 'Sam', 'the change');
  },
  'contacts.phone-email.manage.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), C.ContactUpdate, { id: a.id, phones: [{ value: ident(h, '+12025550143'), primary: true }, { value: '+12025550177' }] }), 'adding a second phone');
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).phones.length, 1, 'Ada is unchanged');
  },
  'contacts.phone-email.manage.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const a = await ada(h, expect);
    await done(expect, rest(h, ADMIN), C.SettingsUpdate, { duplicates: 'not-allowed' }, 'duplicates are not allowed');
    try {
      const message = refused(expect, await call(rest(h, 'Sam'), C.ContactUpdate, { id: a.id, emails: [{ value: ident(h, 'ada@example.com'), primary: true }, { value: ident(h, 'bob@example.com') }] }), 'invalid_input', 'adding Bob\'s email to Ada', 'emails');
      mentions(expect, message, ['Bob', b.id], 'the error names Bob as the Contact that holds this email');
      expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).emails.length, 1, 'nothing is written');
    } finally {
      await done(expect, rest(h, ADMIN), C.SettingsUpdate, { duplicates: 'allowed' }, 'duplicates allowed again for later steps');
    }
  },
  'contacts.phone-email.manage.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, emails: [{ value: ident(h, 'ada@example.com'), primary: true }, { value: typedEmail(ident(h, 'ada@example.com')) }] }, 'adding the same email again');
    expect.equal((await getContact(expect, rest(h, 'Sam'), a.id)).emails.length, 1, 'it stays one email');
  },
  'contacts.phone-email.manage.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.ContactUpdate, { id: a.id, phones: [{ value: ident(h, '+12025550143'), primary: true }, { value: '+12025550177' }, { value: '+12025550188' }] }, 'three phones');
    const saved = await done(expect, sam, C.ContactUpdate, { id: a.id, phones: [{ value: '+12025550177' }, { value: '+12025550188' }] }, 'removing the primary');
    expect.equal(saved.phone, '+12025550177', 'the oldest remaining phone becomes primary');
  },

  'contacts.upsert.ac1': async ({ h, expect }) => {
    const u = unique();
    const email = u.email('ada');
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', lastName: 'Lovelace', email }, 'Ada with her email and no phone');
    const { key, cli } = await upsertApp(h, expect);
    const out = await done(expect, cli, C.ContactUpsert, { email: email.toUpperCase(), phone: u.phone, tags: ['webinar'] }, 'the App upserting her email in capitals with a phone and a tag');
    expect.equal(out.result, 'updated', 'the response says updated');
    expect.equal(out.contact.id, a.id, "and gives Ada's id");
    const after = await getContact(expect, rest(h, OWNER), a.id);
    expect.equal(after.phone, u.phone, 'Ada gains the phone');
    expect.ok(after.tags.some((t) => t.name === 'webinar'), "and the tag 'webinar'");
    expect.equal(await withEmail(h, expect, email), 1, 'no new Contact exists');
    await loggedAs(h, expect, a.id, 'app', key.key.id, 'the Activity log names the App');
  },
  'contacts.upsert.ac2': async ({ h, expect }) => {
    const email = unique().email('cy');
    expect.equal(await withEmail(h, expect, email), 0, 'no Contact has it yet');
    const { cli } = await upsertApp(h, expect);
    const out = await done(expect, cli, C.ContactUpsert, { email }, 'the App upserting an email nobody has');
    expect.equal(out.result, 'created', 'the response says created');
    expect.equal(await withEmail(h, expect, email), 1, 'a new Contact is added');
  },
  'contacts.upsert.ac3': async ({ h, expect }) => {
    const u = unique();
    const owner = rest(h, OWNER);
    await done(expect, rest(h, ADMIN), C.SettingsUpdate, { matchFirst: 'email' }, 'Acme matches email first');
    const a = await done(expect, owner, C.ContactCreate, { firstName: 'Ada', email: u.email('ada') }, 'Ada with her email');
    const b = await done(expect, owner, C.ContactCreate, { firstName: 'Bob', email: u.email('bob'), phone: u.phone }, 'Bob with his phone');
    const { cli } = await upsertApp(h, expect);
    const out = await done(expect, cli, C.ContactUpsert, { email: u.email('ada'), phone: u.phone, city: 'Lyon' }, "the App upserting Ada's email with Bob's phone");
    expect.equal([out.result, out.contact.id], ['updated', a.id], 'Ada is the Contact updated');
    const after = await getContact(expect, owner, a.id);
    expect.equal([after.city, after.phone], ['Lyon', null], 'Ada is updated except the phone');
    expect.equal(out.skipped, [{ field: 'phone', heldBy: b.id }], 'the response says the phone belongs to Bob');
    const bobAfter = await getContact(expect, owner, b.id);
    expect.equal([bobAfter.version, bobAfter.phone], [b.version, u.phone], 'Bob is unchanged');
  },
  'contacts.upsert.ac4': async ({ h, expect }) => {
    const email = unique().email('reader');
    const dev = await developerApp(h, expect, 'contacts reader', ['contacts.view', 'contacts.create', 'contacts.edit']);
    const { app, driver } = await install(h, expect, rest(h, ADMIN), dev.developerApp.id, { scopes: ['contacts.view'] });
    try {
      const message = refused(expect, await call(driver, C.ContactUpsert, { email }), 'forbidden', 'the read-only App upserting a Contact');
      mentions(expect, message, ['contacts.create'], 'the error names the missing scope');
      expect.equal(await withEmail(h, expect, email), 0, 'nothing is written');
    } finally {
      await done(expect, rest(h, ADMIN), P.AppUninstall, { id: app.id }, 'uninstalling the app');
    }
  },
  'contacts.upsert.ac5': async ({ h, expect }) => {
    const { cli } = await upsertApp(h, expect);
    const before = (await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting Contacts')).count;
    const message = refused(expect, await call(cli, C.ContactUpsert, { firstName: 'Nobody', city: 'Paris' }), 'invalid_input', 'the App upserting with neither email nor phone', 'email');
    mentions(expect, message, ['email', 'phone'], 'the error names the missing field');
    expect.equal((await done(expect, rest(h, OWNER), C.ContactList, { limit: 1 }, 'counting Contacts again')).count, before, 'nothing is written');
  },
  'contacts.upsert.ac6': async ({ h, expect }) => {
    const email = unique().email('ada');
    const a = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Ada', email, city: 'Paris' }, 'Ada in Paris');
    const { cli } = await upsertApp(h, expect);
    const out = await done(expect, cli, C.ContactUpsert, { email, city: '' }, 'the App upserting Ada with an empty city');
    expect.equal(out.contact.id, a.id, 'it matches Ada');
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).city, 'Paris', "Ada's city stays Paris");
  },
} satisfies Bindings;
