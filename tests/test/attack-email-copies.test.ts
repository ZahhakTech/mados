// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { fund, marketingReady } from './attack-email.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const ADMIN = 'Acme Admin';
const MINUTE = 60_000;
const LONG = 8 * MINUTE;
const TAG = newId().slice(-5).toLowerCase();

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h);
  await marketingReady(h);
}, 10 * MINUTE);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
const owner = (): Driver => rest(h, OWNER, 'Acme');

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
  ['Hannah', 'Okafor'],
  ['Luis', 'Moreno'],
  ['Grace', 'Whitfield'],
];
let met = 0;

async function patient(): Promise<{ id: string; email: string; firstName: string }> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const id = ok<{ id: string }>(await admin().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
  return { id, email, firstName };
}

async function dndPatient(): Promise<{ id: string; email: string; firstName: string }> {
  const p = await patient();
  ok(await admin().call('contacts.dnd.set', { id: p.id, channels: ['email'], on: true }), 'turning on her email Do Not Disturb');
  return p;
}

const outside = (who: string) => `${who}.${key('o')}@baysidedental.example`.toLowerCase();

interface NotSent {
  role: 'cc' | 'bcc';
  address: string;
  why: string;
}

interface Message {
  id: string;
  conversationId: string;
  status: string;
  statusDetail: string | null;
  cc: string[];
  bcc: string[];
  notSentTo: NotSent[];
}

const messageOf = async (id: string, d: Driver = admin()): Promise<Message> => ok<Message>(await d.call('conversations.messages.get', { id }), 'reading the message');

async function emailIdOf(messageId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM email_messages WHERE message_id = $1 ORDER BY created_at DESC LIMIT 1', [messageId]);
  return rows[0]?.id ?? '';
}

interface EmailLog {
  status: string;
  statusDetail: string | null;
  notSentTo: NotSent[];
}

const emailLogOf = async (id: string, d: Driver = admin()): Promise<EmailLog> => ok<EmailLog>(await d.call('email-logs.get', { id }), 'reading the email');

const handed = (subject: string) => h.fakes.email.sent.filter((m) => m.subject === subject).map((m) => ({ to: [...(m.to ?? [])], cc: [...(m.cc ?? [])], bcc: [...(m.bcc ?? [])] }));

const subjectOf = (what: string) => `${what} ${key('s')}`;

async function sent(contactId: string, input: Record<string, unknown>): Promise<Message> {
  return ok<Message>(await admin().call('conversations.send', { contactId, channel: 'email', body: 'Your treatment plan is ready to review.', purpose: 'informational:treatment', ...input }), `sending ${String(input['subject'])}`);
}

describe('a Cc or Bcc copy the send gate stops as the email is recorded', () => {
  it('is left out and the email goes to the rest: the message and the email keep each copy left out with why, its Cc and Bcc hold only the copies it went to, and nothing names them in its details', async () => {
    const rosa = await patient();
    const dan = await dndPatient();
    const ana = await dndPatient();
    const carer = outside('carer');
    const records = outside('records');
    const subject = subjectOf('Your treatment plan');
    const answered = await sent(rosa.id, { subject, cc: [carer, dan.email], bcc: [records, ana.email] });
    await h.engine?.settle();
    const message = await messageOf(answered.id);
    const email = await emailLogOf(await emailIdOf(answered.id));
    const left: NotSent[] = [
      { role: 'cc', address: dan.email, why: 'Do Not Disturb' },
      { role: 'bcc', address: ana.email, why: 'Do Not Disturb' },
    ];
    expect(
      {
        answered: { notSentTo: answered.notSentTo, cc: answered.cc, bcc: answered.bcc },
        message: { status: message.status, cc: message.cc, bcc: message.bcc, notSentTo: message.notSentTo, detailNames: [dan.email, ana.email].some((a) => (message.statusDetail ?? '').includes(a)) || /Not sent to/.test(message.statusDetail ?? '') },
        email: { notSentTo: email.notSentTo, detailNames: /Not sent to/.test(email.statusDetail ?? '') },
        handed: handed(subject),
      },
      JSON.stringify(answered),
    ).toEqual({
      answered: { notSentTo: left, cc: [carer], bcc: [records] },
      message: { status: 'sent', cc: [carer], bcc: [records], notSentTo: left, detailNames: false },
      email: { notSentTo: left, detailNames: false },
      handed: [{ to: [rosa.email], cc: [carer], bcc: [records] }],
    });
  }, LONG);

  it("an opt-out of the email's purpose, by a patient only in Cc: left out of an email of that purpose (unsubscribed), the rest still get it; an email of another purpose to her as a copy still reaches her", async () => {
    const rosa = await patient();
    const dan = await patient();
    ok(await admin().call('consent.withdraw', { destination: { email: dan.email }, kind: 'opt-out', channel: 'email', purpose: 'informational:offers', method: 'staff-request' }), 'he asks the front desk to stop offer emails');
    const offer = subjectOf('Whitening offer for patients');
    const notice = subjectOf('Your appointment has moved');
    const marketing = await sent(rosa.id, { subject: offer, purpose: 'informational:offers', body: 'Book a whitening session this month.', cc: [dan.email] });
    const informational = await sent(rosa.id, { subject: notice, body: 'Your appointment is now at 10:30.', cc: [dan.email] });
    await h.engine?.settle();
    expect({
      marketing: { notSentTo: (await messageOf(marketing.id)).notSentTo, handed: handed(offer) },
      informational: { notSentTo: (await messageOf(informational.id)).notSentTo, handed: handed(notice) },
    }).toEqual({
      marketing: { notSentTo: [{ role: 'cc', address: dan.email, why: 'unsubscribed' }], handed: [{ to: [rosa.email], cc: [], bcc: [] }] },
      informational: { notSentTo: [], handed: [{ to: [rosa.email], cc: [dan.email], bcc: [] }] },
    });
  }, LONG);

  it('a stopped To address stops the whole email: the copies get nothing', async () => {
    const dan = await dndPatient();
    const carer = outside('carer');
    const subject = subjectOf('Your treatment plan');
    const answered = await sent(dan.id, { subject, cc: [carer], bcc: [outside('records')] });
    await h.engine?.settle();
    const message = await messageOf(answered.id);
    expect({ status: message.status, notSentTo: message.notSentTo, handed: handed(subject) }, JSON.stringify(message)).toEqual({ status: 'blocked', notSentTo: [], handed: [] });
  }, LONG);

  it('the conversation shows "Not sent to …" under the email, for each copy left out, once it is sent', async () => {
    const rosa = await patient();
    const dan = await dndPatient();
    const subject = subjectOf('Your x-ray results');
    const answered = await sent(rosa.id, { subject, cc: [outside('carer'), dan.email] });
    await h.engine?.settle();
    const status = (await messageOf(answered.id)).status;
    const browser = await h.browser();
    const page = await browser.page({ as: ADMIN, subAccount: 'Acme' });
    try {
      await page.setViewportSize({ width: 1440, height: 960 });
      await page.goto(browser.path('Acme', `conversations/${answered.conversationId}`));
      const lines = page.getByTestId('message-not-sent-to');
      await lines.first().waitFor({ timeout: 30_000 }).catch(() => undefined);
      const shown = (await lines.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim());
      expect({ status, shown }).toEqual({ status: 'sent', shown: [`Not sent to ${dan.email} (Do Not Disturb)`] });
    } finally {
      await page.context().close().catch(() => undefined);
    }
  }, LONG);
});

describe('a copy stopped while the email waits to leave', () => {
  it('holds the whole email as it leaves: nobody gets it, the copies that may get it included', async () => {
    const rosa = await patient();
    const dan = await patient();
    const records = outside('records');
    const subject = subjectOf('Your check-up reminder');
    const answered = await sent(rosa.id, { subject, cc: [dan.email], bcc: [records], scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString() });
    const waiting = await messageOf(answered.id);
    ok(await admin().call('contacts.dnd.set', { id: dan.id, channels: ['email'], on: true }), 'he turns on email Do Not Disturb while it waits');
    await h.dispatch?.move(61 * MINUTE);
    await h.engine?.settle();
    const left = await messageOf(answered.id);
    expect(
      { waiting: { status: waiting.status, notSentTo: waiting.notSentTo, cc: waiting.cc }, left: left.status, handed: handed(subject) },
      JSON.stringify(left),
    ).toEqual({ waiting: { status: 'scheduled', notSentTo: [], cc: [dan.email] }, left: 'blocked', handed: [] });
  }, LONG);
});

async function stepRan(contactId: string, send: Record<string, unknown>): Promise<{ outcome: string; reason: string | null }> {
  const step = { id: key('email'), kind: 'send', channel: 'email', body: 'Your winter check-up is due.', ...send, next: null };
  const wf = ok<{ id: string }>(await owner().call('workflows.create', { name: `Winter check-up email ${key('w')}`, type: 'informational:reminders', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'making the workflow').id;
  ok(await owner().call('workflows.publish', { id: wf }), 'publishing it');
  const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contactId] }), 'enrolling her').enrollments[0]?.id ?? '';
  let entry: { stepId: string | null; outcome: string; reason: string | null } | undefined;
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const run = ok<{ log: { stepId: string | null; outcome: string; reason: string | null }[] }>(await owner().call('workflows.enrollments.get', { id }), 'reading the run');
    entry = run.log.find((l) => l.stepId === step.id);
    if (entry && entry.outcome !== 'waiting') break;
    await h.clock.advance(MINUTE);
  }
  ok(await owner().call('workflows.unpublish', { id: wf }), 'unpublishing it');
  return { outcome: entry?.outcome ?? 'none', reason: entry?.reason ?? null };
}

describe("a workflow's email step", () => {
  it('sends to the copies that may get it, and its log names each copy left out and why', async () => {
    const rosa = await patient();
    const dan = await dndPatient();
    const ana = await dndPatient();
    const carer = outside('carer');
    const subject = subjectOf('Winter check-up');
    const ran = await stepRan(rosa.id, { subject, cc: [carer, dan.email], bcc: [ana.email] });
    expect({ ran, handed: handed(subject) }).toEqual({
      ran: { outcome: 'done', reason: `Not sent to ${dan.email} (Do Not Disturb). Not sent to ${ana.email} (Do Not Disturb).` },
      handed: [{ to: [rosa.email], cc: [carer], bcc: [] }],
    });
  }, LONG);

  it('with an email template, its preview text (merge fields filled) reaches the email', async () => {
    const rosa = await patient();
    const subject = subjectOf('Winter check-up');
    const template = ok<{ id: string }>(
      await owner().call('email-templates.create', { name: `Winter check-up ${key('t')}`, subject, document: [{ type: 'heading', props: { text: 'Time for your winter check-up', level: 1 } }, { type: 'text', props: { text: 'Book online or call the front desk.' } }] }),
      'making the template',
    ).id;
    const ran = await stepRan(rosa.id, { emailTemplateId: template, body: undefined, previewText: 'Hi {{contact.first_name}}, your winter check-up is due' });
    const mail = h.fakes.email.sent.filter((m) => m.subject === subject);
    expect({ outcome: ran.outcome, mails: mail.length, preview: mail.map((m) => (m.html ?? '').includes(`Hi ${rosa.firstName}, your winter check-up is due`)) }, JSON.stringify(ran)).toEqual({ outcome: 'done', mails: 1, preview: [true] });
  }, LONG);
});

describe('a Role that hides the Contact\'s email', () => {
  it('sees none of the addresses left out, in the message or the email, each copy left out answered with its address hidden', async () => {
    const rosa = await patient();
    const dan = await dndPatient();
    const ana = await dndPatient();
    const subject = subjectOf('Your treatment plan');
    const answered = await sent(rosa.id, { subject, cc: [outside('carer'), dan.email], bcc: [ana.email] });
    await h.engine?.settle();
    const emailId = await emailIdOf(answered.id);
    const ownerSees = (await messageOf(answered.id)).notSentTo.map((n) => n.address);
    const org = await h.tenant(OWNER, null);
    const roleId = (await h.roles.create(org, { name: `Front desk ${TAG} ${key('r')}`, rights: { contacts: ['view'], conversations: ['view'], email: ['view'] }, hiddenFields: ['email'] })).id;
    if (!roleId) throw new Error('the Role has no id');
    await h.roles.assign(org, h.world.user('Sam').id, { roleId });
    try {
      const sam = rest(h, 'Sam', 'Acme');
      const message = await sam.call('conversations.messages.get', { id: answered.id });
      const email = await sam.call('email-logs.get', { id: emailId });
      const text = JSON.stringify([message, email]);
      const notSent = (out: typeof message) => (out.ok ? ((out.data as { notSentTo?: NotSent[] }).notSentTo ?? null) : out.error.code);
      expect({ ownerSees, named: [dan.email, ana.email].filter((a) => text.includes(a)), message: notSent(message), email: notSent(email) }, text.slice(0, 1500)).toEqual({
        ownerSees: [dan.email, ana.email],
        named: [],
        message: [
          { role: 'cc', address: 'hidden', why: 'Do Not Disturb' },
          { role: 'bcc', address: 'hidden', why: 'Do Not Disturb' },
        ],
        email: [
          { role: 'cc', address: 'hidden', why: 'Do Not Disturb' },
          { role: 'bcc', address: 'hidden', why: 'Do Not Disturb' },
        ],
      });
    } finally {
      await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Sam').id, { builtIn: 'user' });
    }
  }, LONG);
});
