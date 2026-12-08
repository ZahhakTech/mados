// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness } from '../src/index.ts';
import { readPdfPages } from '../src/pdf.ts';
import { fund, marketingReady, recipient, unsubscribeToken } from './attack-email.ts';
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
  const org = await h.tenant(OWNER, null);
  const roleId = (await h.roles.create(org, { name: `Front desk ${TAG}`, rights: { contacts: ['view'], conversations: ['view', 'export'], email: ['view'] }, hiddenFields: ['email'] })).id;
  if (!roleId) throw new Error('the Role has no id');
  await h.roles.assign(org, h.world.user('Sam').id, { roleId });
}, 10 * MINUTE);
afterAll(async () => {
  if (h) await h.roles.assign(await h.tenant(OWNER, null), h.world.user('Sam').id, { builtIn: 'user' }).catch(() => undefined);
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
const owner = (): Driver => rest(h, OWNER, 'Acme');
const sam = (): Driver => rest(h, 'Sam', 'Acme');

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

async function patient(): Promise<{ id: string; email: string }> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  const id = ok<{ id: string }>(await admin().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
  return { id, email };
}

const outside = (who: string) => `${who}.${key('o')}@baysidedental.example`.toLowerCase();

const subjectOf = (what: string) => `${what} ${key('s')}`;

interface Message {
  id: string;
  conversationId: string;
  status: string;
  statusDetail: string | null;
}

const messageOf = async (id: string, d: Driver = admin()): Promise<Message> => ok<Message>(await d.call('conversations.messages.get', { id }), 'reading the message');

async function emailIdOf(messageId: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id::text FROM email_messages WHERE message_id = $1 ORDER BY created_at DESC LIMIT 1', [messageId]);
  return rows[0]?.id ?? '';
}

const handed = (subject: string) => h.fakes.email.sent.filter((m) => m.subject === subject).map((m) => ({ to: [...(m.to ?? [])], cc: [...(m.cc ?? [])], bcc: [...(m.bcc ?? [])] }));

async function unsubscribes(who: { id: string; email: string }): Promise<void> {
  const offer = ok<Message>(
    await admin().call('conversations.send', { contactId: who.id, channel: 'email', subject: subjectOf('Spring whitening offer'), body: 'Book a whitening session this spring.', purpose: 'marketing' }),
    'a marketing email to her',
  );
  const token = await unsubscribeToken(h, await emailIdOf(offer.id));
  ok(await recipient(h).call('email.unsubscribe', { token }), 'she unsubscribes through its link');
}

async function complains(who: { email: string }): Promise<void> {
  const acme = h.world.subAccount('Acme');
  await h.pools.admin.query("INSERT INTO email_suppressions (sub_account_id, account_id, id, address, scope, reason) VALUES ($1, $2, gen_random_uuid(), $3, 'sending-business', 'complaint')", [acme.id, acme.accountId, who.email]);
}

async function suppressionsOf(address: string): Promise<string[]> {
  return ok<{ suppressions: { reason: string; clearedAt: string | null }[] }>(await owner().call('email-suppressions.list', { address }), 'listing the suppressions')
    .suppressions.filter((s) => s.clearedAt === null)
    .map((s) => s.reason);
}

async function heldAsItLeaves(contactId: string, input: Record<string, unknown>, meanwhile: () => Promise<void>): Promise<{ message: Message; emailId: string; waiting: string }> {
  const answered = ok<Message>(
    await admin().call('conversations.send', {
      contactId,
      channel: 'email',
      body: 'Your treatment plan is ready to review.',
      purpose: 'informational:treatment',
      ...input,
      scheduledAt: new Date(h.clock.now() + 60 * MINUTE).toISOString(),
    }),
    `scheduling ${String(input['subject'])}`,
  );
  const waiting = (await messageOf(answered.id)).status;
  await meanwhile();
  await h.dispatch?.move(61 * MINUTE);
  let message = await messageOf(answered.id);
  for (let i = 0; i < 20 && (message.status === 'scheduled' || message.status === 'queued'); i++) {
    await h.engine?.settle();
    message = await messageOf(answered.id);
  }
  return { message, emailId: await emailIdOf(answered.id), waiting };
}

interface EmailLog {
  id: string;
  status: string;
  statusDetail: string | null;
}

const flat = (text: string) => text.replace(/\s+/g, '').toLowerCase();

async function exported(d: Driver, conversationId: string): Promise<string> {
  const file = ok<{ url: string }>(await d.call('conversations.export', { conversationIds: [conversationId], format: 'pdf' }), 'exporting the conversation as a PDF');
  const response = await h.fetch(file.url, { method: 'GET', headers: {} });
  if (response.status !== 200) throw new Error(`the export's link answered ${response.status}`);
  return (await readPdfPages(new Uint8Array(await response.arrayBuffer()).slice())).text.join('\n');
}

async function reads(d: Driver, message: Message, emailId: string, subject: string) {
  const one = ok<Message>(await d.call('conversations.messages.get', { id: message.id }), 'reading the message');
  const thread = ok<{ messages: Message[] }>(await d.call('conversations.messages.list', { conversationId: message.conversationId }), 'reading the conversation');
  const conversation = ok<unknown>(await d.call('conversations.get', { id: message.conversationId, markRead: false }), 'opening the conversation');
  const email = ok<EmailLog>(await d.call('email-logs.get', { id: emailId }), 'reading the email');
  const log = ok<{ emails: EmailLog[] }>(await d.call('email-logs.list', { q: subject }), 'searching the email log');
  const pdf = await exported(d, message.conversationId);
  return {
    detail: {
      'conversations.messages.get': one.statusDetail,
      'conversations.messages.list': thread.messages.find((m) => m.id === message.id)?.statusDetail ?? 'missing',
      'email-logs.get': email.statusDetail,
      'email-logs.list': log.emails.find((e) => e.id === emailId)?.statusDetail ?? 'missing',
    },
    texts: {
      'conversations.messages.get': JSON.stringify(one),
      'conversations.messages.list': JSON.stringify(thread),
      'conversations.get': JSON.stringify(conversation),
      'email-logs.get': JSON.stringify(email),
      'email-logs.list': JSON.stringify(log),
      'conversations.export pdf': pdf,
    },
  };
}

function naming(texts: Record<string, string>, addresses: readonly string[]): Record<string, string[]> {
  return Object.fromEntries(Object.entries(texts).map(([surface, text]) => [surface, addresses.filter((a) => flat(text).includes(flat(a)))]));
}

const everywhere = (words: string) => ({ 'conversations.messages.get': words, 'conversations.messages.list': words, 'email-logs.get': words, 'email-logs.list': words });

const NO_ONE = { 'conversations.messages.get': [], 'conversations.messages.list': [], 'conversations.get': [], 'email-logs.get': [], 'email-logs.list': [], 'conversations.export pdf': [] };

describe("a Role that hides the Contact's email, reading an email held as it leaves by a copy that unsubscribed", () => {
  it('finds neither the Cc (typed in capitals) nor the Bcc address anywhere: email-logs.get and .list, the message, its list, the conversation, its PDF export', async () => {
    const rosa = await patient();
    const dan = await patient();
    const ana = await patient();
    const typed = dan.email.toUpperCase();
    const ccSubject = subjectOf('Spring check-up offer');
    const bccSubject = subjectOf('Whitening for the family');
    const dndOn = (who: { id: string }) => async () => void ok(await admin().call('contacts.dnd.set', { id: who.id, channels: ['email'], on: true }), 'email Do Not Disturb on while it waits');
    const cc = await heldAsItLeaves(rosa.id, { subject: ccSubject, body: 'Book your spring check-up this month.', cc: [typed] }, dndOn(dan));
    const bcc = await heldAsItLeaves(rosa.id, { subject: bccSubject, body: 'Bring the family for whitening.', bcc: [ana.email] }, dndOn(ana));
    const addresses = [dan.email, ana.email];
    const ownerCc = await reads(owner(), cc.message, cc.emailId, ccSubject);
    const samCc = await reads(sam(), cc.message, cc.emailId, ccSubject);
    const samBcc = await reads(sam(), bcc.message, bcc.emailId, bccSubject);
    const ownerBcc = await reads(owner(), bcc.message, bcc.emailId, bccSubject);
    expect(
      {
        held: [cc.waiting, cc.message.status, bcc.waiting, bcc.message.status],
        handed: [...handed(ccSubject), ...handed(bccSubject)],
        ownerNames: { cc: naming(ownerCc.texts, addresses)['email-logs.get'], bcc: naming(ownerBcc.texts, addresses)['email-logs.get'] },
        samSees: { cc: naming(samCc.texts, addresses), bcc: naming(samBcc.texts, addresses) },
      },
      JSON.stringify({ samCc: samCc.detail, samBcc: samBcc.detail }),
    ).toEqual({
      held: ['scheduled', 'blocked', 'scheduled', 'blocked'],
      handed: [],
      ownerNames: { cc: [dan.email], bcc: [ana.email] },
      samSees: { cc: NO_ONE, bcc: NO_ONE },
    });
  }, LONG);
});

describe("an email held as it leaves by one of its copies says so in one wording, on the email and its message; a Role hiding the Contact's email reads \"a copy\"", () => {
  it('a Cc who turned on email Do Not Disturb while it waited, the address typed in capitals (consent, at dispatch)', async () => {
    const rosa = await patient();
    const dan = await patient();
    const subject = subjectOf('Your treatment plan');
    const held = await heldAsItLeaves(rosa.id, { subject, cc: [dan.email.toUpperCase(), outside('carer')] }, async () => {
      ok(await admin().call('contacts.dnd.set', { id: dan.id, channels: ['email'], on: true }), 'he turns on email Do Not Disturb while it waits');
    });
    const ownerReads = await reads(owner(), held.message, held.emailId, subject);
    const samReads = await reads(sam(), held.message, held.emailId, subject);
    expect({
      status: held.message.status,
      handed: handed(subject),
      owner: Object.fromEntries(Object.entries(ownerReads.detail).map(([k, v]) => [k, v?.toLowerCase() ?? null])),
      sam: samReads.detail,
      samPdf: flat(samReads.texts['conversations.export pdf']).includes(flat("Not sent: a copy can't receive email (Do Not Disturb). Remove it from Cc to send it.")),
      samNames: naming(samReads.texts, [dan.email]),
    }).toEqual({
      status: 'blocked',
      handed: [],
      owner: everywhere(`Not sent: ${dan.email} can't receive email (Do Not Disturb). Remove them from Cc to send it.`.toLowerCase()),
      sam: everywhere("Not sent: a copy can't receive email (Do Not Disturb). Remove it from Cc to send it."),
      samPdf: true,
      samNames: NO_ONE,
    });
  }, LONG);

  it("a Bcc who marked an email from the practice as spam while it waited (Email's suppressions, as it leaves)", async () => {
    const rosa = await patient();
    const ana = await patient();
    const subject = subjectOf('Your treatment plan');
    const held = await heldAsItLeaves(rosa.id, { subject, bcc: [ana.email] }, () => complains(ana));
    const ownerReads = await reads(owner(), held.message, held.emailId, subject);
    const samReads = await reads(sam(), held.message, held.emailId, subject);
    expect({
      suppressed: await suppressionsOf(ana.email),
      status: held.message.status,
      handed: handed(subject),
      owner: ownerReads.detail,
      sam: samReads.detail,
      samPdf: flat(samReads.texts['conversations.export pdf']).includes(flat("Not sent: a copy can't receive email (marked as spam). Remove it from Bcc to send it.")),
      samNames: naming(samReads.texts, [ana.email]),
    }).toEqual({
      suppressed: ['complaint'],
      status: 'blocked',
      handed: [],
      owner: everywhere(`Not sent: ${ana.email} can't receive email (marked as spam). Remove them from Bcc to send it.`),
      sam: everywhere("Not sent: a copy can't receive email (marked as spam). Remove it from Bcc to send it."),
      samPdf: true,
      samNames: NO_ONE,
    });
  }, LONG);

  it("a Cc who opted out of the email's purpose while it waited, with no Do Not Disturb and no suppression (consent's ledger, at dispatch)", async () => {
    const rosa = await patient();
    const luis = await patient();
    const purpose = 'informational:treatment-plans';
    const subject = subjectOf('Your treatment plan');
    const held = await heldAsItLeaves(rosa.id, { subject, purpose, cc: [luis.email] }, async () => {
      ok(
        await admin().call('consent.withdraw', { contactId: luis.id, destination: { email: luis.email }, channel: 'email', purpose, method: 'email-reply', words: 'Please stop sending me treatment plans by email.' }),
        'he opts out of treatment plan emails',
      );
    });
    const dnd = ok<{ dnd?: string[] }>(await admin().call('contacts.get', { id: luis.id }), 'reading him').dnd ?? [];
    const ownerReads = await reads(owner(), held.message, held.emailId, subject);
    const samReads = await reads(sam(), held.message, held.emailId, subject);
    expect({
      dnd: dnd.includes('email'),
      suppressed: await suppressionsOf(luis.email),
      status: held.message.status,
      handed: handed(subject),
      owner: ownerReads.detail,
      sam: samReads.detail,
      samPdf: flat(samReads.texts['conversations.export pdf']).includes(flat("Not sent: a copy can't receive email (unsubscribed). Remove it from Cc to send it.")),
      samNames: naming(samReads.texts, [luis.email]),
    }).toEqual({
      dnd: false,
      suppressed: [],
      status: 'blocked',
      handed: [],
      owner: everywhere(`Not sent: ${luis.email} can't receive email (unsubscribed). Remove them from Cc to send it.`),
      sam: everywhere("Not sent: a copy can't receive email (unsubscribed). Remove it from Cc to send it."),
      samPdf: true,
      samNames: NO_ONE,
    });
  }, LONG);
});

describe('a To address stopped while the email waits, its copies free to get it', () => {
  it("still stops the whole email in its own words, never the copy's: Do Not Disturb (consent's words) and an unsubscribe (Email's)", async () => {
    const dan = await patient();
    const ana = await patient();
    const carer = outside('carer');
    const quiet = subjectOf('Your treatment plan');
    const offer = subjectOf('Whitening offer for patients');
    const dnd = await heldAsItLeaves(dan.id, { subject: quiet, cc: [carer], bcc: [outside('records')] }, async () => {
      ok(await admin().call('contacts.dnd.set', { id: dan.id, channels: ['email'], on: true }), 'he turns on email Do Not Disturb while it waits');
    });
    const unsubscribed = await heldAsItLeaves(ana.id, { subject: offer, purpose: 'marketing', body: 'Book a whitening session this month.' }, () => unsubscribes(ana));
    const ownerDnd = (await reads(owner(), dnd.message, dnd.emailId, quiet)).detail;
    const ownerUnsubscribed = (await reads(owner(), unsubscribed.message, unsubscribed.emailId, offer)).detail;
    const copyWords = /can't receive email|Remove (them|it) from/;
    const all = (detail: Record<string, string | null>, test: (words: string) => boolean) => Object.values(detail).every((words) => words !== null && test(words));
    expect(
      {
        status: [dnd.message.status, unsubscribed.message.status],
        handed: [...handed(quiet), ...handed(offer)],
        dnd: all(ownerDnd, (w) => w.startsWith('Do Not Disturb (DND) is on for email on this Contact.') && !copyWords.test(w)),
        unsubscribed: all(ownerUnsubscribed, (w) => new RegExp(`^Not sent: ${ana.email.replace(/\./g, '\\.')} unsubscribed from this business's marketing email on \\d{4}-\\d{2}-\\d{2}\\.$`).test(w) && !copyWords.test(w)),
      },
      JSON.stringify({ ownerDnd, ownerUnsubscribed }),
    ).toEqual({ status: ['blocked', 'blocked'], handed: [], dnd: true, unsubscribed: true });
  }, LONG);
});
