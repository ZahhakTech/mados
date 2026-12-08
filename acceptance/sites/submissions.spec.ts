// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import * as C from '../contracts/contacts.ts';
import * as R from '../contracts/records.ts';
import { fake } from '../_support/fakes.ts';
import { number } from '../_support/phone.ts';
import { ada, bob, field, getContact, ident, typedEmail } from '../_support/steps.ts';
import { W, chain, enrolled, enrollmentsOf, live, note, notEnrolled, trigger } from '../_support/workflows.ts';
import {
  ASSIGNED_SITES, BIRCH_ADMIN, DAY, HIDES_BUDGET_SITES, KIM, MISSING, PARIS, PL, S, USER, addressOf, approvalOf, asKim, assistant, call, contactOf, data, done, entries, form, forbiddenEach, open,
  placeForm, publish, publishForm, quoteFields, refused, rest, sameRefusal, siteWith, submissions, submit, undoAction, userId, visitor, visitorFrom, withRole,
  without, type Form,
} from './helpers.ts';

const BASE = ['sites.forms.create', 'sites.forms.update', 'sites.projects.create', 'sites.pages.update', 'sites.projects.publish', 'contacts.create', 'custom-fields.create', 'custom-fields.list', 'sites.submissions.list'];
const WF = ['workflows.create', 'workflows.update', 'workflows.publish', 'workflows.enrollments.list'];

export const uses: BindingFile['uses'] = {
  'sites.form.submit.ac1': [...BASE, 'notifications.list'],
  'sites.form.submit.ac2': BASE,
  'sites.form.submit.ac3': BASE,
  'sites.form.submit.ac4': BASE,
  'sites.form.submit.ac5': BASE,
  'sites.form.submit.ac6': [...BASE, ...WF],
  'sites.form.submit.ac7': [...BASE, ...WF],
  'sites.form.submit.ac8': [...BASE, 'sites.forms.open'],
  'sites.form.submit.ac9': [...BASE, 'conversations.send'],
  'sites.form.submissions.ac1': BASE,
  'sites.form.submissions.ac2': BASE,
  'sites.form.submissions.ac3': [...BASE, 'records.owner.set'],
  'sites.form.submissions.ac4': BASE,
  'sites.form.submissions.ac5': [...BASE, 'grants.create', 'approvals.get'],
  'sites.form.submissions.ac6': BASE,
  'sites.form.submissions.ac7': [...BASE, 'activity-log.undo'],
  'sites.form.submissions.ac8': BASE,
};

type Sent = { status: string; submissionId: string | null; contactId: string | null; deviceToken: string };

async function quotePage(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], extra: Partial<In<typeof S.FormCreate>> = {}) {
  const day = await field(h, expect, 'Preferred day');
  const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', quoteFields(day.key), extra));
  const site = await publish(h, expect, await placeForm(h, expect, await siteWith(h, expect, 'Acme home', ['/']), quote.id));
  return { quote, page: addressOf(site), dayKey: day.key };
}

const sent = (outcome: Parameters<typeof data>[0], what: string): Sent => data<Sent>(outcome, what);

async function contactsWith(h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], email: string) {
  return (await done(expect, rest(h, 'Owner of Harbor'), C.ContactList, { filter: { field: 'email', op: 'is', value: email.toLowerCase() }, limit: 10 }, `finding ${email}`)).contacts;
}

const formWorkflow = (h: Parameters<typeof rest>[0], expect: Parameters<typeof done>[0], formId: string) => live(h, expect, `New enquiry ${Date.now()}`, chain([trigger(W.TRIGGERS.formSubmitted, { formId })], [note('Enquiry received')]));

async function forty(h: Parameters<typeof rest>[0], quote: Form, page: string, adaEmail: string): Promise<string> {
  let adas = '';
  for (let i = 0; i < 40; i++) {
    const email = i === 0 ? adaEmail : ident(h, `buyer${i}@example.com`);
    const out = await sent(await submit(visitor(h), quote.id, { email, name: i === 0 ? 'Ada Lovelace' : `Buyer ${i}` }, { pageUrl: page, deviceToken: `device-${i}` }), `submission ${i + 1}`);
    if (i === 0) adas = out.submissionId ?? '';
  }
  return adas;
}

export default {
  'sites.form.submit.ac9': async ({ h, expect }) => {
    await number(h, expect, 'Acme main number');
    const b = await bob(h, expect);
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'phone', label: 'Phone', type: 'phone', mapTo: 'contact.phone', verify: true, required: true }]));
    const mark = fake(h, 'sms').sent.length;
    const first = await sent(await submit(visitor(h), quote.id, { phone: b.phone }, { deviceToken: 'bob-phone' }), 'Bob entering his number');
    expect.equal([first.status, first.submissionId], ['awaiting-code', null], 'nothing is saved before the code matches');
    await h.engine?.settle();
    const code = /\b(\d{4,8})\b/.exec(fake(h, 'sms').sent.slice(mark).find((m) => m.to === b.phone)?.body ?? '')?.[1];
    if (!code) throw new Error('no code reached Bob by SMS');
    const ok = await sent(await submit(visitor(h), quote.id, { phone: b.phone }, { deviceToken: 'bob-phone', phoneCode: code }), 'Bob typing the code');
    expect.ok(ok.status === 'saved' && ok.submissionId !== null, 'the submission is saved once the code matches');
    const other = ident(h, '+12025550188');
    await submit(visitor(h), quote.id, { phone: other }, { deviceToken: 'other-phone' });
    for (let i = 0; i < 3; i++) await submit(visitor(h), quote.id, { phone: other }, { deviceToken: 'other-phone', phoneCode: '000000' });
    refused(expect, await submit(visitor(h), quote.id, { phone: other }, { deviceToken: 'other-phone', phoneCode: '000001' }), 'quota_exceeded', 'a fourth try after 3 wrong codes');
  },

  'sites.form.submit.ac7': async ({ h, expect }) => {
    const { quote, page } = await quotePage(h, expect);
    const workflow = await formWorkflow(h, expect, quote.id);
    const bot = visitorFrom(h, { address: '198.51.100.66' });
    const results: Sent[] = [];
    for (let i = 0; i < 500; i++) {
      const outcome = await submit(bot.driver, quote.id, { email: ident(h, `bot${i}@example.com`) }, { pageUrl: page, deviceToken: `bot-${i}` });
      if (outcome.ok) results.push(outcome.data as Sent);
    }
    expect.ok(results.filter((r) => r.status === 'spam').length >= 450, `they are marked as spam (${results.filter((r) => r.status === 'spam').length} of 500)`);
    const added = (await contactsWith(h, expect, ident(h, 'bot499@example.com'))).length;
    expect.equal(added, 0, 'and kept out of Contacts');
    const person = await sent(await submit(visitorFrom(h, PARIS).driver, quote.id, { email: ident(h, 'real.person@example.com') }, { pageUrl: page }), 'a person on another network');
    expect.equal(person.status, 'saved', 'a person on another network can still submit');
    const personContact = await contactOf(h, expect, person.submissionId);
    if (personContact) await enrolled(h, expect, workflow.id, personContact, 'the person enrolled');
    const spamContact = await contactOf(h, expect, results.find((r) => r.status === 'spam')?.submissionId ?? null);
    if (spamContact) await notEnrolled(h, expect, workflow.id, spamContact, 'the spam starts no workflow');
  },

  'sites.form.submit.ac2': async ({ h, expect }) => {
    const { quote, page } = await quotePage(h, expect);
    const before = (await submissions(h, expect, quote.id)).submissions.length;
    refused(expect, await submit(visitor(h), quote.id, { name: 'No Email' }, { pageUrl: page }), 'invalid_input', 'submitting without an email', 'answers.email');
    expect.equal((await submissions(h, expect, quote.id)).submissions.length, before, 'nothing is saved');
  },
  'sites.form.submit.ac3': async ({ h, expect }) => {
    const { quote } = await quotePage(h, expect);
    const before = (await submissions(h, expect, quote.id)).submissions.length;
    const direct = await h.anonymous('Harbor Digital', 'Acme').driver('rest').call(S.FormSubmit.name, { formId: quote.id, answers: { name: 'Skipped checks', email: '' } });
    refused(expect, direct, 'invalid_input', 'a direct request with no email', 'answers.email');
    expect.equal((await submissions(h, expect, quote.id)).submissions.length, before, 'nothing is saved');
  },
  'sites.form.submit.ac4': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { [budget.key]: 1000 } });
    const { quote, page } = await quotePage(h, expect);
    await sent(await submit(visitor(h), quote.id, { email: a.email, name: 'Ada Lovelace', [budget.key]: 999999, budget: 999999, 'contact.budget': 999999 }, { pageUrl: page }), 'a crafted submission with a Budget');
    expect.equal(JSON.stringify((await getContact(expect, rest(h, 'Owner of Harbor'), a.id)).fields?.[budget.key]), JSON.stringify(a.fields?.[budget.key]), "Ada's Budget is unchanged");
  },
  'sites.form.submit.ac6': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const { quote, page } = await quotePage(h, expect);
    const workflow = await formWorkflow(h, expect, quote.id);
    await sent(await submit(visitor(h), quote.id, { email: b.email }, { pageUrl: page }), 'Bob submitting');
    await enrolled(h, expect, workflow.id, b.id, 'the workflow to start for Bob');
    expect.equal((await enrollmentsOf(h, expect, workflow.id, b.id)).length, 1, 'once');
  },
  'sites.form.submit.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page } = await quotePage(h, expect);
    const phone = await sent(await submit(visitor(h), quote.id, { name: 'Ada Lovelace', email: a.email }, { pageUrl: page }), 'Ada submitting on her phone');
    await h.clock.advance(7 * DAY);
    const hers = data<{ prefill: Record<string, unknown> }>(await call(visitor(h), S.FormOpen, { id: quote.id, deviceToken: phone.deviceToken }), 'Ada opening the form on that phone');
    expect.equal([hers.prefill['name'], hers.prefill['email']], ['Ada Lovelace', a.email], 'her name and email are prefilled on her phone');
    const other = data<{ prefill: Record<string, unknown> }>(await call(visitor(h), S.FormOpen, { id: quote.id }), 'someone else opening it on another device');
    expect.equal(other.prefill, {}, 'nothing is prefilled on the other device');
  },
  'sites.form.submissions.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page } = await quotePage(h, expect);
    const adas = await forty(h, quote, page, a.email ?? '');
    const week = await submissions(h, expect, quote.id, USER, { from: new Date(h.clock.now() - 7 * DAY).toISOString(), to: new Date(h.clock.now() + 60_000).toISOString() });
    expect.ok(week.submissions.some((s) => s.id === adas), "this week's list holds Ada's");
    const one = await done(expect, rest(h, USER), S.SubmissionGet, { id: adas, pdf: true }, "opening Ada's submission");
    expect.ok(one.answers['email'] === a.email && one.contactId === a.id && one.pageUrl !== null && typeof one.at === 'string' && 'utm' in one.source, 'they see every answer, her Contact, the page, source and time');
    expect.equal(Buffer.from(one.pdfBase64 ?? '', 'base64').subarray(0, 5).toString('latin1'), '%PDF-', 'and can download it as a PDF');
  },
  'sites.form.submissions.ac2': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const quote = await publishForm(h, expect, await form(h, expect, 'Quote request', [{ key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email' }, { key: 'budget', label: 'Budget', type: 'number', mapTo: `contact.${budget.key}` }]));
    const out = await sent(await submit(visitor(h), quote.id, { email: ident(h, 'cy@example.com'), budget: 4321 }), 'a submission with a Budget');
    await withRole(h, 'Kim', HIDES_BUDGET_SITES, async () => {
      const one = await done(expect, rest(h, 'Kim'), S.SubmissionGet, { id: out.submissionId ?? MISSING }, 'opening it');
      expect.ok(!('budget' in one.answers) && !JSON.stringify(one).includes('4321'), 'Budget is hidden in the submission');
      const exported = await done(expect, rest(h, 'Kim'), S.SubmissionExport, { formId: quote.id }, 'exporting the list');
      const csv = (await open(h, exported.url)).body;
      expect.ok(!/budget/i.test(csv) && !csv.includes('4321'), 'and in the export');
    });
  },
  'sites.form.submissions.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect, { ownerId: userId(h, USER) } as never);
    const b = await bob(h, expect, { ownerId: userId(h, KIM) } as never);
    const { quote, page } = await quotePage(h, expect);
    const hers = await sent(await submit(visitor(h), quote.id, { email: a.email }, { pageUrl: page }), "Ada's submission");
    const his = await sent(await submit(visitor(h), quote.id, { email: b.email }, { pageUrl: page }), "Bob's submission");
    await withRole(h, USER, ASSIGNED_SITES, async () => {
      const seen = (await submissions(h, expect, quote.id, USER)).submissions.map((s) => s.id);
      expect.ok(seen.includes(hers.submissionId ?? '') && !seen.includes(his.submissionId ?? ''), "he sees Ada's submission and not Bob's");
    });
  },
  'sites.form.submissions.ac4': async ({ h, expect }) => {
    const { quote } = await quotePage(h, expect);
    await asKim(h, without('export'), async (kim) => forbiddenEach(expect, await call(kim, S.SubmissionExport, { formId: quote.id }), 'exporting the submissions'));
  },
  'sites.form.submissions.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page } = await quotePage(h, expect);
    await forty(h, quote, page, a.email ?? '');
    const { driver } = await assistant(h, expect);
    const approvalId = approvalOf(expect, await call(driver, S.SubmissionExport, { formId: quote.id }), 'the assistant exporting all 40');
    expect.equal((await done(expect, driver, PL.ApprovalGet, { id: approvalId }, 'polling')).status, 'waiting', 'the export waits for a person; no file exists');
  },
  'sites.form.submissions.ac6': async ({ h, expect }) => {
    const { quote, page } = await quotePage(h, expect);
    await submit(visitor(h), quote.id, { email: ident(h, 'cy@example.com') }, { pageUrl: page });
    const exported = await done(expect, rest(h, USER), S.SubmissionExport, { formId: quote.id }, 'exporting');
    await h.clock.advance(Date.parse(exported.expiresAt) - h.clock.now() + 1000);
    const later = await open(h, exported.url);
    expect.ok(later.status >= 400, `the expired link is refused (${later.status})`);
  },
  'sites.form.submissions.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page } = await quotePage(h, expect);
    const hers = await sent(await submit(visitor(h), quote.id, { email: a.email }, { pageUrl: page }), "Ada's submission");
    const contactEntries = (await entries(h, a.id)).length;
    await done(expect, rest(h, USER), S.SubmissionDelete, { id: hers.submissionId ?? MISSING }, 'deleting it');
    await undoAction(h, expect, hers.submissionId ?? MISSING, S.SubmissionDelete.name);
    expect.ok((await submissions(h, expect, quote.id)).submissions.some((s) => s.id === hers.submissionId), 'the submission is back');
    expect.equal((await entries(h, a.id)).length, contactEntries, "Ada's Contact was never changed");
  },
  'sites.form.submissions.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page } = await quotePage(h, expect);
    const hers = await sent(await submit(visitor(h), quote.id, { email: a.email }, { pageUrl: page }), "Ada's submission");
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    sameRefusal(expect, await call(birch, S.SubmissionGet, { id: hers.submissionId ?? MISSING }), await call(birch, S.SubmissionGet, { id: MISSING }), "the Admin of Birch opening Ada's submission");
  },
  'sites.form.submit.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page, dayKey } = await quotePage(h, expect, { notify: [userId(h, KIM)] });
    const out = await sent(await submit(visitor(h), quote.id, { name: 'Ada Lovelace', email: typedEmail(a.email ?? ''), preferredDay: 'Tuesday' }, { pageUrl: `${page}?utm_source=newsletter` }), 'the visitor submitting');
    expect.equal(await contactOf(h, expect, out.submissionId), a.id, "it matches Ada's existing Contact");
    expect.equal((await getContact(expect, rest(h, 'Owner of Harbor'), a.id)).fields?.[dayKey], 'Tuesday', "Ada's Contact gets Preferred day Tuesday");
    expect.equal((await contactsWith(h, expect, a.email ?? '')).length, 1, 'no second Contact is made');
    const saved = await done(expect, rest(h, USER), S.SubmissionGet, { id: out.submissionId ?? MISSING }, 'reading the submission');
    expect.ok(saved.pageUrl?.startsWith(page) && saved.source.utm['utm_source'] === 'newsletter', 'the submission records the page and source');
    const kims = await done(expect, rest(h, KIM), R.NotificationList, {}, "reading Kim's Notifications");
    expect.ok(kims.notifications.some((n) => n.recordId === a.id), 'Kim gets a Notification naming Ada');
  },
  'sites.form.submit.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const { quote, page } = await quotePage(h, expect);
    const before = (await entries(h, a.id)).length;
    const key = `press-${Date.now()}`;
    const first = await sent(await submit(visitor(h), quote.id, { email: a.email, preferredDay: 'Monday' }, { pageUrl: page, idempotencyKey: key }), 'the first press');
    const second = await sent(await submit(visitor(h), quote.id, { email: a.email, preferredDay: 'Monday' }, { pageUrl: page, idempotencyKey: key }), 'the second press');
    expect.equal(second.submissionId, first.submissionId, 'one submission is saved');
    expect.equal((await submissions(h, expect, quote.id)).submissions.filter((s) => s.contactId === a.id).length, 1, 'once');
    expect.equal((await entries(h, a.id)).length, before + 1, 'and the Contact is updated once');
  },
} satisfies Bindings;

