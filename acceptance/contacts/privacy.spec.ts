// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, C, HIDES_BUDGET, PDF, R, ada, call, checkLink, clock, contactRights, done, entries, field, forbidden, getContact, lastEntry, mentions, notFound, open, passTo, poll,
  refused, rest, withRole,
} from '../_support/steps.ts';
import { withdraw } from '../consent/support.ts';
import { PAY_TOOLS, P, paidInvoice, readInvoice } from '../_support/payments.ts';
import { V, conversationsOf, fresh } from '../_support/messaging.ts';
import { MAIL_TOOLS, SMS_TOOLS, freshEmail, marketingEmail, person, sms, unsubscribed } from './sends.ts';
import { ASK_TOOLS, askFor, cardOf } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

export const uses: BindingFile['uses'] = {
  'contacts.erase.ac1': ['contacts.get', 'contacts.list', 'search.query', 'contacts.erasures.get', 'records.notes.create', 'records.files.upload', 'contacts.update'],
  'contacts.erase.ac2': ['contacts.get'],
  'contacts.erase.ac3': ['contacts.get', 'activity-log.undo'],
  'contacts.data-export.ac1': ['records.notes.create', 'records.files.upload', 'records.files.link', 'custom-fields.list', 'custom-fields.create'],
  'contacts.data-export.ac3': ['custom-fields.list', 'custom-fields.create'],
  'contacts.data-export.ac4': ['records.files.link'],
  'contacts.erase.ac4': [...MAIL_TOOLS],
  'contacts.erase.ac5': [...PAY_TOOLS, 'payments.transactions.list'],
  'contacts.erase.ac8': [...SMS_TOOLS, ...MAIL_TOOLS, 'search.query', 'contacts.erasures.get'],
  'contacts.data-export.ac5': [...SMS_TOOLS, 'consent.withdraw', 'records.files.link'],
  'contacts.erase.ac7': [...ASK_TOOLS, 'contacts.create', 'contacts.get'],
};

export const pending: BindingFile['pending'] = {
  'contacts.erase.ac6': 'needs a restore of Acme from a backup, which the local harness cannot take or replay; it runs with the restore drills on a large test machine',
};

export default {
  'contacts.erase.ac1': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const a = await ada(h, expect, { lastName: 'Erasable', email: 'erase.me@example.com' });
    await done(expect, admin, R.NoteCreate, { recordIds: [a.id], body: 'Private note about erase.me' }, 'a note');
    await done(expect, admin, R.FileUpload, { recordId: a.id, name: 'id.pdf', contentType: 'application/pdf', contentBase64: PDF }, 'a file');
    await done(expect, admin, C.ContactUpdate, { id: a.id, city: 'Paris' }, 'some history');
    await done(expect, admin, C.ContactErase, { id: a.id }, 'erasing Ada');
    await notFound(expect, admin, a.id, 'Ada is gone');
    const filter = { field: 'email', op: 'is', value: 'erase.me@example.com' } as const;
    expect.equal((await done(expect, admin, C.ContactList, { filter }, 'the list')).count, 0, 'gone from lists');
    expect.equal((await done(expect, admin, C.ContactList, { filter, trash: true }, 'the trash')).count, 0, 'and the trash');
    expect.ok(!(await done(expect, admin, C.SearchQuery, { q: 'erase.me@example.com' }, 'search')).hits.some((x) => x.id === a.id), 'and search');
    const history = await entries(h, a.id);
    expect.ok(history.length >= 3, 'her Activity log entries remain');
    expect.ok(!JSON.stringify(history).includes('erase.me') && !JSON.stringify(history).includes('Erasable'), 'without her values');
    const done_ = await poll(async () => {
      const erasure = await done(expect, admin, C.ErasureGet, { id: a.id }, 'the erasure');
      return erasure.completedAt === null ? null : erasure;
    }, 'the erasure to complete');
    expect.ok(done_.completedAt !== null, 'a completion record appears once every copy is done');
  },
  'contacts.erase.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', { rights: contactRights(['delete']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.ContactErase, { id: a.id }), `over ${d.surface}`);
    });
    await getContact(expect, rest(h, ADMIN), a.id, 'nothing changes');
  },
  'contacts.erase.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const admin = rest(h, ADMIN);
    await done(expect, admin, C.ContactErase, { id: a.id }, 'erasing Ada');
    const erasure = await lastEntry(h, a.id);
    const message = refused(expect, await call(admin, R.ActivityUndo, { entryId: erasure.id }), 'invalid_input', 'undoing the erasure', 'entryId');
    mentions(expect, message, ['cannot be undone'], 'the tool says erasure cannot be undone');
    await notFound(expect, admin, a.id, 'nothing changes');
  },
  'contacts.erase.ac4': async ({ h, expect }) => {
    const email = freshEmail();
    const a = await ada(h, expect, { email });
    await unsubscribed(h, expect, email);
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    const again = await done(expect, rest(h, 'Sam'), C.ContactCreate, { firstName: 'Ada', lastName: 'Again', email }, "adding a new Contact with Ada's email");
    const mail = await marketingEmail(h, expect, again.id);
    expect.equal(mail.status, 'blocked', `the marketing email is blocked: ${mail.statusDetail ?? ''}`);
  },
  'contacts.erase.ac5': async ({ h, expect }) => {
    const { invoice, payment, contactId } = await paidInvoice(h, expect);
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: contactId }, 'erasing Ada');
    const kept = await readInvoice(h, expect, invoice.id);
    expect.equal([kept.id, kept.status], [invoice.id, 'paid'], 'the invoice stays');
    const ledger = await done(expect, rest(h, ADMIN), P.TransactionList, { limit: 200 }, 'reading the payments ledger');
    expect.ok(ledger.transactions.some((t) => t.id === payment.id || t.invoiceId === invoice.id), 'and its ledger postings stay');
  },
  'contacts.erase.ac8': async ({ h, expect }) => {
    const email = freshEmail();
    const a = await person(h, expect);
    await done(expect, rest(h, 'Sam'), C.ContactUpdate, { id: a.id, email }, 'Ada has an email of her own');
    const words = fresh('erasable words');
    await sms(h, expect, a.id, words);
    await marketingEmail(h, expect, a.id);
    expect.ok((await conversationsOf(h, expect, a.id, ADMIN)).length >= 1, 'Ada has conversations');
    await done(expect, rest(h, ADMIN), C.ContactErase, { id: a.id }, 'erasing Ada');
    const left = expect.done<{ conversations: unknown[] }>(await rest(h, ADMIN).call(V.ConversationList.name, { filter: { contactId: a.id } }), 'listing her conversations');
    expect.equal(left.conversations.length, 0, 'her messages are gone from Conversations');
    const found = await done(expect, rest(h, ADMIN), C.SearchQuery, { q: words }, 'searching her words');
    expect.equal(found.hits.length, 0, 'and from search');
    await poll(async () => (await done(expect, rest(h, ADMIN), C.ErasureGet, { id: a.id }, 'the erasure')).completedAt, 'the completion record covering her messages');
  },
  'contacts.data-export.ac5': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const a = await person(h, expect);
    const words = fresh('exported words');
    await sms(h, expect, a.id, words);
    await withdraw(h, expect, { contactId: a.id, channel: 'sms', purpose: 'marketing', method: 'staff-request' }, 'Ada asks for no marketing texts');
    const exported = await done(expect, admin, C.ContactExportData, { id: a.id }, "exporting Ada's data");
    const response = await checkLink(h, expect, await done(expect, admin, R.FileLink, { fileId: exported.fileId }, 'a link to the archive'), 'the archive');
    const archive = JSON.parse(await response.text()) as { messages?: unknown[]; consent?: unknown[] };
    expect.ok(JSON.stringify(archive.messages ?? []).includes(words), `the archive holds her messages, got ${JSON.stringify(archive.messages).slice(0, 200)}`);
    expect.ok((archive.consent ?? []).length > 0, `and her consent history, got ${JSON.stringify(archive.consent).slice(0, 200)}`);
  },
  'contacts.data-export.ac1': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const admin = rest(h, ADMIN);
    const a = await ada(h, expect, { fields: { budget: 1234 } });
    await done(expect, admin, R.NoteCreate, { recordIds: [a.id], body: 'Wants a call' }, 'a note');
    await done(expect, admin, R.FileUpload, { recordId: a.id, name: 'signed.pdf', contentType: 'application/pdf', contentBase64: PDF }, 'a file');
    const logged = (await entries(h, a.id)).length;
    const exported = await done(expect, admin, C.ContactExportData, { id: a.id }, "exporting Ada's data");
    const response = await checkLink(h, expect, await done(expect, admin, R.FileLink, { fileId: exported.fileId }, 'a link to the archive'), 'the archive');
    expect.ok((await response.arrayBuffer()).byteLength > 0, 'one archive holds her data');
    expect.equal((await entries(h, a.id)).length, logged + 1, 'the Activity log records the export');
  },
  'contacts.data-export.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await withRole(h, 'Kim', { rights: contactRights(['export']) }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.ContactExportData, { id: a.id }), `over ${d.surface}`);
    });
  },
  'contacts.data-export.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    await withRole(h, 'Kim', HIDES_BUDGET, async () => {
      const outcome = await call(rest(h, 'Kim'), C.ContactExportData, { id: a.id });
      forbidden(expect, outcome, "exporting Ada's data");
      mentions(expect, outcome.ok ? '' : outcome.error.message, ['incomplete'], 'it says the export would be incomplete for this Role');
    });
  },
  'contacts.data-export.ac4': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const a = await ada(h, expect);
    const exported = await done(expect, admin, C.ContactExportData, { id: a.id }, "exporting Ada's data");
    const old = await done(expect, admin, R.FileLink, { fileId: exported.fileId }, 'a link to the archive');
    await passTo(h, Date.parse(old.expiresAt) + 60_000);
    const stale = await open(h, old.url);
    expect.ok(stale.status !== 200, `opening the expired link is refused, got ${stale.status}`);
    expect.refused(await call(rest(h, 'Sam'), R.FileLink, { fileId: exported.fileId }), 'not_found', "Sam asking for a fresh link to the Admin's export");
    const fresh = await done(expect, admin, R.FileLink, { fileId: exported.fileId }, 'the Admin asking for a fresh link');
    const life = (Date.parse(fresh.expiresAt) - clock(h)) / 1000;
    expect.ok(life > 0 && life <= R.FILE_LINK_MAX_SECONDS, `the fresh link is short-lived again (${life}s)`);
    expect.equal((await open(h, fresh.url)).status, 200, 'the fresh link opens');
  },
  'contacts.erase.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const asked = await askFor(h, expect, ADMIN, 'Erase Ada Lovelace', [{ tool: 'contacts.erase', input: { id: a.id } }]);
    const card = cardOf(expect, asked, 'contacts.erase', 'erasing Ada');
    expect.equal(card.recordIds, [a.id], 'the card names Ada');
    mentions(expect, card.summary, ['Ada'], 'the card names Ada');
    expect.ok(/undo|for good|cannot be (undone|reversed)|permanent/i.test(card.summary), `and says the action cannot be undone: "${card.summary}"`);
    expect.equal((await getContact(expect, rest(h, ADMIN), a.id)).firstName, 'Ada', 'nothing happens until the Admin confirms');
  },
} satisfies Bindings;
