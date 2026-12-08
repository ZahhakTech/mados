// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Harness } from '../src/index.ts';
import { connectNumber } from './attack-conversations.ts';
import { bootPayments, payAccount } from './attack-payments.ts';
import {
  GOOD,
  OWNER,
  agreementTree,
  clientTree,
  events,
  linkOf,
  makeDocument,
  ok,
  once,
  person,
  prose,
  rest,
  said,
  settle,
  template,
  tokenOf,
  typed,
  visitor,
  withRole,
  type Doc,
  type Person,
  type Template,
} from './attack-documents-fields.ts';

const DAY = 24 * 60 * 60 * 1000;

let h: Harness;
let written: Template;
beforeAll(async () => {
  h = await bootPayments({ engine: true, template: await acceptanceTemplate() });
  await payAccount(h, 'Acme');
  written = await template(h, { body: prose(clientTree()) });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Delivery {
  channel: 'email' | 'sms';
  status: 'sent' | 'delivered' | 'failed' | 'complained' | 'blocked';
  reason: string | null;
}
type Recipient = Doc['recipients'][number] & { delivery?: Delivery | null };
type DocOut = Omit<Doc, 'recipients'> & { recipients: Recipient[] };
interface MessageOut {
  id: string;
  status: string;
  statusDetail: string | null;
}

const owner = (subAccount = 'Acme') => rest(h, OWNER, subAccount);

async function get(id: string, subAccount = 'Acme'): Promise<DocOut> {
  return ok<DocOut>(await owner(subAccount).call('payments.documents.get', { id }), 'the Owner reading the document');
}

function recipientOf(doc: DocOut, contactId: string): Recipient {
  const found = doc.recipients.find((r) => r.contactId === contactId);
  if (!found) throw new Error(`no recipient ${contactId} in ${JSON.stringify(doc.recipients)}`);
  return found;
}

async function deliveryOf(id: string, contactId: string): Promise<Delivery | null> {
  return recipientOf(await get(id), contactId).delivery ?? null;
}

async function kept(documentId: string, contactId: string): Promise<Partial<Record<'email' | 'sms', string>> | null> {
  const { rows } = await h.pools.admin.query<{ sent_messages: Partial<Record<'email' | 'sms', string>> | null }>(
    'SELECT sent_messages FROM payments.document_recipients WHERE document_id = $1 AND contact_id = $2',
    [documentId, contactId],
  );
  if (rows.length !== 1) throw new Error(`no recipient row for ${contactId}`);
  return rows[0]?.sent_messages ?? null;
}

async function keptId(documentId: string, contactId: string, channel: 'email' | 'sms'): Promise<string> {
  const id = (await kept(documentId, contactId))?.[channel];
  if (typeof id !== 'string') throw new Error(`no ${channel} message kept for ${contactId}: ${JSON.stringify(await kept(documentId, contactId))}`);
  return id;
}

async function message(id: string, subAccount = 'Acme'): Promise<MessageOut> {
  return ok<MessageOut>(await owner(subAccount).call('conversations.messages.get', { id }), 'the Owner reading the message');
}

async function providerIdOf(messageId: string, channel: 'email' | 'sms'): Promise<string> {
  for (let i = 0; i < 40; i++) {
    await settle(h);
    const { rows } =
      channel === 'email'
        ? await h.pools.admin.query<{ provider_id: string | null }>('SELECT provider_id FROM email_messages WHERE message_id = $1 AND provider_id IS NOT NULL ORDER BY created_at DESC LIMIT 1', [messageId])
        : await h.pools.admin.query<{ provider_id: string | null }>('SELECT provider_id FROM messages WHERE id = $1 AND provider_id IS NOT NULL', [messageId]);
    const found = rows[0]?.provider_id;
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const { rows } = await h.pools.admin.query<{ status: string; status_detail: string | null }>('SELECT status, status_detail FROM messages WHERE id = $1', [messageId]);
  throw new Error(`the ${channel} message ${messageId} was never handed to the provider: ${JSON.stringify(rows)}`);
}

async function messageBecomes(id: string, want: string, subAccount = 'Acme'): Promise<MessageOut> {
  let last: MessageOut | null = null;
  for (let i = 0; i < 40; i++) {
    await settle(h);
    last = await message(id, subAccount);
    if (last.status === want) return last;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`message ${id} never became ${want}: ${JSON.stringify(last)}`);
}

async function reportEmail(messageId: string, event: 'delivered' | 'bounced' | 'complained', bounce?: 'mailbox-does-not-exist' | 'permanent-other' | 'temporary'): Promise<void> {
  const providerId = await providerIdOf(messageId, 'email');
  const answered = await h.fakes.email.report(providerId, event, bounce === undefined ? {} : { bounce });
  if (answered.status !== 200) throw new Error(`the email ${event} report was answered ${answered.status}`);
  await settle(h);
}

async function reportText(messageId: string, status: 'delivered' | 'undelivered' | 'failed', errorCode?: string): Promise<void> {
  const providerId = await providerIdOf(messageId, 'sms');
  const answered = await h.fakes.sms.report(providerId, status, errorCode === undefined ? {} : { errorCode });
  if (answered.status < 200 || answered.status >= 300) throw new Error(`the text ${status} report was answered ${answered.status}`);
  await settle(h);
}

async function sentTo(who: Person, channels: ('email' | 'sms')[] = ['email']): Promise<DocOut> {
  const doc = await makeDocument(h, written.id, [{ contactId: who.id }]);
  ok(await owner().call('payments.documents.send', { ids: [doc.id], channels }), `sending it by ${channels.join(' and ')}`);
  await settle(h);
  return get(doc.id);
}

const MAPPED: Record<string, Delivery['status']> = { scheduled: 'sent', queued: 'sent', sent: 'sent', delivered: 'delivered', read: 'delivered', failed: 'failed', undelivered: 'failed', complained: 'complained', blocked: 'blocked', cancelled: 'blocked' };
function expected(channel: 'email' | 'sms', m: MessageOut): Delivery {
  const status = MAPPED[m.status];
  if (!status) throw new Error(`a message status the mapping does not know: ${m.status}`);
  const problem = status === 'failed' || status === 'complained' || status === 'blocked';
  return { channel, status, reason: problem && m.statusDetail !== null && m.statusDetail !== '' ? m.statusDetail : null };
}

let phones = 0;
const texted = (first: string, last: string) => person(h, first, last, 'Acme', { phone: `+1312555${String(2000 + ++phones).padStart(4, '0')}` });

let number: Promise<unknown> | null = null;
const textingReady = () => (number ??= connectNumber(h, 'Acme'));

describe("an email's delivery", () => {
  it('regression: a link sent by email reads sent; once the provider reports it bounced it reads failed by email with the message\'s reason', async () => {
    const ada = await person(h, 'Ada', 'Bounced');
    const doc = await sentTo(ada);
    const id = await keptId(doc.id, ada.id, 'email');
    expect(recipientOf(doc, ada.id).delivery).toEqual({ channel: 'email', status: 'sent', reason: null });
    await reportEmail(id, 'bounced', 'mailbox-does-not-exist');
    const failed = await messageBecomes(id, 'failed');
    expect(failed.statusDetail, 'guard: the bounce gave the message a reason').toBeTruthy();
    expect(await deliveryOf(doc.id, ada.id)).toEqual({ channel: 'email', status: 'failed', reason: failed.statusDetail });
  }, 5 * 60_000);

  it('regression: a delivered report reads delivered with no reason; a later spam complaint reads complained with its reason', async () => {
    const bob = await person(h, 'Bob', 'Complains');
    const doc = await sentTo(bob);
    const id = await keptId(doc.id, bob.id, 'email');
    await reportEmail(id, 'delivered');
    await messageBecomes(id, 'delivered');
    expect(await deliveryOf(doc.id, bob.id)).toEqual({ channel: 'email', status: 'delivered', reason: null });
    await reportEmail(id, 'complained');
    const complained = await messageBecomes(id, 'complained');
    expect(complained.statusDetail, 'guard: the complaint gave the message a reason').toBeTruthy();
    expect(await deliveryOf(doc.id, bob.id)).toEqual({ channel: 'email', status: 'complained', reason: complained.statusDetail });
  }, 5 * 60_000);

  it('regression: a temporary bounce leaves it sent', async () => {
    const cy = await person(h, 'Cyrus', 'Deferred');
    const doc = await sentTo(cy);
    const id = await keptId(doc.id, cy.id, 'email');
    await reportEmail(id, 'bounced', 'temporary');
    const m = await message(id);
    expect(['queued', 'sent'], `the message after a temporary bounce: ${JSON.stringify(m)}`).toContain(m.status);
    expect(await deliveryOf(doc.id, cy.id)).toEqual({ channel: 'email', status: 'sent', reason: null });
  }, 5 * 60_000);
});

describe('each recipient their own', () => {
  it("regression: two signers sent at once each read their own message: one bounced, the other still sent; in signing order, the second's link the platform sends on their turn reads sent and then its own bounce", async () => {
    const t = await template(h, { body: prose(agreementTree()) });
    const mia = await person(h, 'Mia', 'Together');
    const ned = await person(h, 'Ned', 'Together');
    const both = await makeDocument(h, t.id, [{ contactId: mia.id, as: 'Client' }, { contactId: ned.id, as: 'Business' }]);
    ok(await owner().call('payments.documents.send', { ids: [both.id], channels: ['email'] }), 'sending both');
    await settle(h);
    const miaId = await keptId(both.id, mia.id, 'email');
    const nedId = await keptId(both.id, ned.id, 'email');
    expect(miaId, 'guard: two messages').not.toBe(nedId);
    await reportEmail(miaId, 'bounced', 'mailbox-does-not-exist');
    const bounced = await messageBecomes(miaId, 'failed');
    const read = await get(both.id);
    expect([recipientOf(read, mia.id).delivery, recipientOf(read, ned.id).delivery]).toEqual([
      { channel: 'email', status: 'failed', reason: bounced.statusDetail },
      { channel: 'email', status: 'sent', reason: null },
    ]);

    const oli = await person(h, 'Oli', 'First');
    const pia = await person(h, 'Pia', 'Second');
    const ordered = await makeDocument(h, t.id, [{ contactId: oli.id, order: 1, as: 'Client' }, { contactId: pia.id, order: 2, as: 'Business' }]);
    const sent = ok<{ documents: DocOut[] }>(await owner().call('payments.documents.send', { ids: [ordered.id], channels: ['email'] }), 'sending in order').documents[0];
    if (!sent) throw new Error('no document answered');
    await settle(h);
    expect(await deliveryOf(ordered.id, pia.id), 'nothing sent to Pia before her turn').toBeNull();
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(linkOf(sent, oli.id)), signature: typed('Oli First'), values: GOOD }), 'Oli signing');
    await once(h, ordered.id, (d) => d.recipients.find((r) => r.contactId === pia.id)?.status === 'sent', "Pia's turn");
    const piaId = await keptId(ordered.id, pia.id, 'email');
    expect(await deliveryOf(ordered.id, pia.id)).toEqual({ channel: 'email', status: 'sent', reason: null });
    await reportEmail(piaId, 'bounced', 'permanent-other');
    const piaBounced = await messageBecomes(piaId, 'failed');
    expect(await deliveryOf(ordered.id, pia.id)).toEqual({ channel: 'email', status: 'failed', reason: piaBounced.statusDetail });
  }, 5 * 60_000);
});

describe('a send again or a reminder takes the place of the last message', () => {
  it("regression: after a bounce, Send again to a corrected email reads the new message's sent, then delivered, never the old failure", async () => {
    const dora = await person(h, 'Dora', 'Corrected');
    const doc = await sentTo(dora);
    const first = await keptId(doc.id, dora.id, 'email');
    await reportEmail(first, 'bounced', 'permanent-other');
    await messageBecomes(first, 'failed');
    expect((await deliveryOf(doc.id, dora.id))?.status).toBe('failed');
    const fixed = `dora.corrected.${Date.now()}@example.com`;
    ok(await owner().call('contacts.update', { id: dora.id, email: fixed }), "correcting Dora's email");
    const mark = h.fakes.email.sent.length;
    ok(await owner().call('payments.documents.send', { ids: [doc.id], channels: ['email'] }), 'sending it again');
    await settle(h);
    const second = await keptId(doc.id, dora.id, 'email');
    expect(second, 'a new message is kept').not.toBe(first);
    expect(await deliveryOf(doc.id, dora.id)).toEqual({ channel: 'email', status: 'sent', reason: null });
    await reportEmail(second, 'delivered');
    await messageBecomes(second, 'delivered');
    expect(await deliveryOf(doc.id, dora.id)).toEqual({ channel: 'email', status: 'delivered', reason: null });
    expect(h.fakes.email.sent.slice(mark).some((m) => m.to.includes(fixed)), 'the new email went to the corrected address').toBe(true);
  }, 5 * 60_000);

  it("regression: Send again to the same bounced address and Remind now each keep a new message, and the read shows that message's own state", async () => {
    const eve = await person(h, 'Eve', 'Unchanged');
    const doc = await sentTo(eve);
    const first = await keptId(doc.id, eve.id, 'email');
    await reportEmail(first, 'bounced', 'permanent-other');
    await messageBecomes(first, 'failed');
    ok(await owner().call('payments.documents.send', { ids: [doc.id], channels: ['email'] }), 'sending it again unchanged');
    await settle(h);
    const second = await keptId(doc.id, eve.id, 'email');
    expect(second, 'the send again keeps a new message').not.toBe(first);
    expect(await deliveryOf(doc.id, eve.id)).toEqual(expected('email', await message(second)));
    const reminded = ok<{ reminded: number }>(await owner().call('payments.documents.remind', { id: doc.id }), 'reminding her now');
    expect(reminded.reminded).toBe(1);
    await settle(h);
    const third = await keptId(doc.id, eve.id, 'email');
    expect(third, 'the reminder keeps a new message').not.toBe(second);
    expect(await deliveryOf(doc.id, eve.id)).toEqual(expected('email', await message(third)));
  }, 5 * 60_000);
});

describe('a link that is held back', () => {
  it('regression: after a spam complaint, Send again to the same address is held back and reads blocked by email with the message\'s reason, not the old complaint', async () => {
    const ines = await person(h, 'Ines', 'Unsubscribed');
    const doc = await sentTo(ines);
    const first = await keptId(doc.id, ines.id, 'email');
    await reportEmail(first, 'delivered');
    await reportEmail(first, 'complained');
    await messageBecomes(first, 'complained');
    const again = await owner().call('payments.documents.send', { ids: [doc.id], channels: ['email'] });
    expect(again.ok, `the send again: ${said(again)}`).toBe(true);
    await settle(h);
    const second = await keptId(doc.id, ines.id, 'email');
    expect(second, 'a new message is kept').not.toBe(first);
    const held = await message(second);
    expect(held.status, `the new message: ${JSON.stringify(held)}`).toBe('blocked');
    expect(held.statusDetail, 'guard: it says why').toBeTruthy();
    expect(await deliveryOf(doc.id, ines.id)).toEqual({ channel: 'email', status: 'blocked', reason: held.statusDetail });
  }, 5 * 60_000);
});

describe('who sees delivery', () => {
  it('regression: a view-only Role, the list (even for the Owner), the signer on their link, and the send and remind answers carry delivery null and no message id; a Role that may send documents, with no Conversations right, sees the failure', async () => {
    const fay = await person(h, 'Fay', 'Watched');
    const doc = await sentTo(fay);
    const id = await keptId(doc.id, fay.id, 'email');
    await reportEmail(id, 'bounced', 'mailbox-does-not-exist');
    await messageBecomes(id, 'failed');
    const ownerSees = await deliveryOf(doc.id, fay.id);
    expect(ownerSees?.status, 'guard: the Owner sees the failure').toBe('failed');

    const viewOnly = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view'] } }, async () => {
      const sam = rest(h, 'Sam');
      const got = ok<DocOut>(await sam.call('payments.documents.get', { id: doc.id }), 'Sam, view only, reading it');
      const listed = ok<{ documents: DocOut[] }>(await sam.call('payments.documents.list', {}), 'Sam listing documents').documents.find((d) => d.id === doc.id);
      return { got, listed };
    });
    expect(recipientOf(viewOnly.got, fay.id).delivery ?? null).toBeNull();
    expect(viewOnly.listed, 'guard: Sam lists it').toBeTruthy();
    expect(viewOnly.listed ? (recipientOf(viewOnly.listed, fay.id).delivery ?? null) : 'unlisted').toBeNull();
    expect(JSON.stringify(viewOnly).includes(id), 'the message id in a view-only answer').toBe(false);

    const senderBefore = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view', 'send'] } }, async () =>
      ok<DocOut>(await rest(h, 'Sam').call('payments.documents.get', { id: doc.id }), 'Sam, who may send documents, reading it'),
    );
    expect(recipientOf(senderBefore, fay.id).delivery, 'a Role that may send, with no Conversations right, sees the failure').toEqual(ownerSees);

    const ownerList = ok<{ documents: DocOut[] }>(await owner().call('payments.documents.list', {}), 'the Owner listing documents').documents.find((d) => d.id === doc.id);
    expect(ownerList ? (recipientOf(ownerList, fay.id).delivery ?? null) : 'unlisted').toBeNull();
    expect(JSON.stringify(ownerList).includes(id)).toBe(false);

    const opened = ok<Record<string, unknown>>(await visitor(h).call('payments.documents.open', { token: tokenOf(linkOf(doc, fay.id)) }), 'Fay opening her link');
    const shown = JSON.stringify(opened);
    expect(shown.includes(id), 'the message id on the signer\'s page').toBe(false);
    expect(/"delivery":\{/.test(shown), `a delivery on the signer's page: ${shown.slice(0, 400)}`).toBe(false);

    const again = ok<{ documents: DocOut[] }>(await owner().call('payments.documents.send', { ids: [doc.id], channels: ['email'] }), 'sending it again');
    const remind = ok<{ document: DocOut }>(await owner().call('payments.documents.remind', { id: doc.id }), 'reminding');
    await settle(h);
    const answers = [...again.documents.flatMap((d) => d.recipients), ...remind.document.recipients];
    expect(answers.map((r) => r.delivery ?? null)).toEqual(answers.map(() => null));

    const sender = await withRole(h, 'Sam', { rights: { contacts: ['view'], payments: ['view', 'send'] } }, async () =>
      ok<DocOut>(await rest(h, 'Sam').call('payments.documents.get', { id: doc.id }), 'Sam, who may send documents, reading it'),
    );
    const latest = await keptId(doc.id, fay.id, 'email');
    expect(recipientOf(sender, fay.id).delivery).toEqual(expected('email', await message(latest)));
  }, 5 * 60_000);

  it("regression: the Owner's assistant over MCP and the Owner over the CLI read the same delivery as over REST", async () => {
    const hal = await person(h, 'Hal', 'Surfaces');
    const doc = await sentTo(hal);
    const id = await keptId(doc.id, hal.id, 'email');
    await reportEmail(id, 'bounced', 'mailbox-does-not-exist');
    const failed = await messageBecomes(id, 'failed');
    const want: Delivery = { channel: 'email', status: 'failed', reason: failed.statusDetail };
    expect(await deliveryOf(doc.id, hal.id), 'guard: REST').toEqual(want);
    const mcp = await h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp').call('payments.documents.get', { id: doc.id });
    const cli = await h.as(OWNER, { subAccount: 'Acme' }).driver('cli').call('payments.documents.get', { id: doc.id });
    expect({
      mcp: mcp.ok ? (recipientOf(mcp.data as DocOut, hal.id).delivery ?? null) : said(mcp),
      cli: cli.ok ? (recipientOf(cli.data as DocOut, hal.id).delivery ?? null) : said(cli),
    }).toEqual({ mcp: want, cli: want });
  }, 5 * 60_000);

  it("regression: Birch's Owner reading Acme's document is answered not found, and sees nothing of its delivery", async () => {
    const gus = await person(h, 'Gus', 'Elsewhere');
    const doc = await sentTo(gus);
    const id = await keptId(doc.id, gus.id, 'email');
    const fromBirch = await owner('Birch').call('payments.documents.get', { id: doc.id });
    expect(fromBirch.ok ? 'ok' : fromBirch.error.code, said(fromBirch)).toBe('not_found');
    expect(JSON.stringify(fromBirch).includes(id)).toBe(false);
  }, 5 * 60_000);
});

describe('tampered kept message ids', () => {
  it("regression: a recipient whose kept id points at Birch's bounced message reads delivery null, by email and by SMS, and a kept id that is no id or a number reads null without failing the read", async () => {
    const birchPerson = await person(h, 'Hana', 'Birchwood', 'Birch');
    const birchSent = ok<MessageOut>(
      await owner('Birch').call('conversations.send', { contactId: birchPerson.id, channel: 'email', subject: 'Your quote', body: 'Your quote is attached.', html: '<p>Your quote is attached.</p>', purpose: 'informational:receipts' }),
      'Birch emailing its own Contact',
    );
    const birchProvider = await providerIdOf(birchSent.id, 'email');
    const reported = await h.fakes.email.report(birchProvider, 'bounced', { bounce: 'mailbox-does-not-exist' });
    expect(reported.status, 'guard: the bounce was taken').toBe(200);
    const birchFailed = await messageBecomes(birchSent.id, 'failed', 'Birch');
    expect(birchFailed.statusDetail, "guard: Birch's message failed with a reason").toBeTruthy();

    const ivy = await person(h, 'Ivy', 'Tampered');
    const doc = await sentTo(ivy);
    const own = await kept(doc.id, ivy.id);
    expect(recipientOf(doc, ivy.id).delivery, 'guard: her own message reads sent').toEqual({ channel: 'email', status: 'sent', reason: null });
    const tamper = async (value: unknown) => {
      const { rowCount } = await h.pools.admin.query('UPDATE payments.document_recipients SET sent_messages = $3::jsonb WHERE document_id = $1 AND contact_id = $2', [doc.id, ivy.id, JSON.stringify(value)]);
      if (rowCount !== 1) throw new Error('the tamper wrote no row');
    };
    const seen: Record<string, unknown> = {};
    for (const [name, value] of [
      ['email', { email: birchSent.id }],
      ['sms', { sms: birchSent.id }],
      ['both', { email: birchSent.id, sms: birchSent.id }],
      ['not an id', { email: 'not-a-message' }],
      ['a number', { email: 42 }],
    ] as const) {
      await tamper(value);
      const read = await owner().call('payments.documents.get', { id: doc.id });
      seen[name] = read.ok ? (recipientOf(read.data as DocOut, ivy.id).delivery ?? null) : `refused ${said(read)}`;
      if (read.ok) expect(JSON.stringify(read.data).includes(birchFailed.statusDetail ?? '\u0000'), `Birch's reason leaked (${name})`).toBe(false);
    }
    expect(seen).toEqual({ email: null, sms: null, both: null, 'not an id': null, 'a number': null });
    await tamper(own);
    expect(await deliveryOf(doc.id, ivy.id), 'her own kept id written back reads sent again').toEqual({ channel: 'email', status: 'sent', reason: null });
  }, 5 * 60_000);
});

describe('email and SMS together', () => {
  it('regression: a text the carrier could not deliver reads failed by SMS though the email was delivered; sent again by email alone, the old text failure is gone', async () => {
    await textingReady();
    const jo = await texted('Jo', 'Twochannels');
    const smsMark = h.fakes.sms.sent.length;
    const doc = await sentTo(jo, ['email', 'sms']);
    const email = await keptId(doc.id, jo.id, 'email');
    const sms = await keptId(doc.id, jo.id, 'sms');
    const smsMessage = await message(sms);
    expect(['queued', 'sent'], `guard: the text went (${JSON.stringify(smsMessage)})`).toContain(smsMessage.status);
    await reportEmail(email, 'delivered');
    await messageBecomes(email, 'delivered');
    expect(h.fakes.sms.sent.length, 'guard: the carrier took the text').toBeGreaterThan(smsMark);
    await reportText(sms, 'undelivered', '30003');
    const failed = await messageBecomes(sms, 'undelivered');
    expect(failed.statusDetail, 'guard: the text failed with a reason').toBeTruthy();
    expect(await deliveryOf(doc.id, jo.id)).toEqual({ channel: 'sms', status: 'failed', reason: failed.statusDetail });

    ok(await owner().call('payments.documents.send', { ids: [doc.id], channels: ['email'] }), 'sending it again by email alone');
    await settle(h);
    const after = await kept(doc.id, jo.id);
    expect(Object.keys(after ?? {}), 'only the email is kept now').toEqual(['email']);
    expect(await deliveryOf(doc.id, jo.id)).toEqual(expected('email', await message(after?.email ?? '')));
  }, 5 * 60_000);

  it('regression: an email that bounced reads failed by email though the text was delivered; a complained email beside a failed text reads the failed text', async () => {
    await textingReady();
    const kai = await texted('Kai', 'Bounceside');
    const doc = await sentTo(kai, ['email', 'sms']);
    const email = await keptId(doc.id, kai.id, 'email');
    const sms = await keptId(doc.id, kai.id, 'sms');
    await reportText(sms, 'delivered');
    await messageBecomes(sms, 'delivered');
    await reportEmail(email, 'bounced', 'mailbox-does-not-exist');
    const bounced = await messageBecomes(email, 'failed');
    expect(await deliveryOf(doc.id, kai.id)).toEqual({ channel: 'email', status: 'failed', reason: bounced.statusDetail });

    const lou = await texted('Lou', 'Ranked');
    const ranked = await sentTo(lou, ['email', 'sms']);
    const lEmail = await keptId(ranked.id, lou.id, 'email');
    const lSms = await keptId(ranked.id, lou.id, 'sms');
    await reportEmail(lEmail, 'delivered');
    await messageBecomes(lEmail, 'delivered');
    await reportEmail(lEmail, 'complained');
    await messageBecomes(lEmail, 'complained');
    expect((await deliveryOf(ranked.id, lou.id))?.status, 'complained beside a text still on its way').toBe('complained');
    await reportText(lSms, 'failed', '30006');
    const textFailed = await messageBecomes(lSms, 'failed');
    expect(await deliveryOf(ranked.id, lou.id)).toEqual({ channel: 'sms', status: 'failed', reason: textFailed.statusDetail });
  }, 5 * 60_000);
});

describe('a document shared only by link', () => {
  const mailsTo = (email: string, mark: number) => h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(email));
  const reminderDue = async (id: string) => (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM engine.scheduled_event WHERE key = $1', [`payments.document-reminder:${id}`])).rows[0]?.n ?? -1;

  it("regression: the second signer's turn gives a link and no email or text, Remind now and the scheduled reminders send nothing, delivery stays null; sent by email later, it goes by email and reminds by email", async () => {
    await textingReady();
    const t = await template(h, { body: prose(agreementTree()) });
    const ada = await texted('Ada', 'Linkfirst');
    const bob = await texted('Bob', 'Linksecond');
    const made = ok<DocOut>(
      await owner().call('payments.documents.create', { templateId: t.id, recipients: [{ contactId: ada.id, order: 1, as: 'Client' }, { contactId: bob.id, order: 2, as: 'Business' }], remindEveryDays: 1 }),
      'making a two-signer document',
    );
    const shared = ok<{ documents: DocOut[] }>(await owner().call('payments.documents.send', { ids: [made.id], channels: ['link'] }), 'sharing its links by hand').documents[0];
    if (!shared) throw new Error('the send answered no document');
    const adaLink = linkOf(shared, ada.id);
    expect(recipientOf(shared, ada.id).status).toBe('sent');
    const mark = h.fakes.email.sent.length;
    const smsMark = h.fakes.sms.sent.length;
    ok(await visitor(h).call('payments.documents.sign', { token: tokenOf(adaLink), signature: typed('Ada Linkfirst'), values: GOOD }), 'Ada signing on her link');
    const turned = await once(h, made.id, (d) => d.recipients.find((r) => r.contactId === bob.id)?.status === 'sent', "Bob's turn");
    const bobNow = recipientOf(turned, bob.id);
    expect(typeof bobNow.url === 'string' && bobNow.url.startsWith('https://'), `Bob has a link: ${JSON.stringify(bobNow)}`).toBe(true);
    await settle(h);
    expect([mailsTo(bob.email, mark).length, mailsTo(ada.email, mark).length, h.fakes.sms.sent.length - smsMark], 'no email or text went').toEqual([0, 0, 0]);
    expect(await kept(made.id, bob.id), 'no message kept for Bob').toBeNull();
    expect(await deliveryOf(made.id, bob.id)).toBeNull();
    expect(await deliveryOf(made.id, ada.id)).toBeNull();

    const remind = ok<{ reminded: number }>(await owner().call('payments.documents.remind', { id: made.id }), 'Remind now');
    expect(remind.reminded).toBe(0);
    expect(await reminderDue(made.id), 'guard: a reminder is due, so the days below run it').toBe(1);
    for (let i = 0; i < 3; i++) {
      await h.clock.advance(DAY);
      await settle(h);
    }
    expect((await events(h, made.id)).filter((a) => a === 'reminded').length, 'no reminder written').toBe(0);
    expect([mailsTo(bob.email, mark).length, h.fakes.sms.sent.length - smsMark], 'nothing sent by reminders').toEqual([0, 0]);
    expect(await deliveryOf(made.id, bob.id)).toBeNull();

    const emailMark = h.fakes.email.sent.length;
    ok(await owner().call('payments.documents.send', { ids: [made.id], channels: ['email'] }), 'sending it by email now');
    await settle(h);
    expect(mailsTo(bob.email, emailMark).length, 'Bob got his link by email').toBeGreaterThan(0);
    expect((await deliveryOf(made.id, bob.id))?.channel).toBe('email');
    const remindedBefore = (await events(h, made.id)).filter((a) => a === 'reminded').length;
    const dayMark = h.fakes.email.sent.length;
    await h.clock.advance(DAY);
    await settle(h);
    expect({
      scheduled: (await events(h, made.id)).filter((a) => a === 'reminded').length - remindedBefore,
      mailed: mailsTo(bob.email, dayMark).length > 0,
    }, 'a day later the scheduled reminder goes by email').toEqual({ scheduled: 1, mailed: true });
    const afterSend = h.fakes.email.sent.length;
    const again = ok<{ reminded: number }>(await owner().call('payments.documents.remind', { id: made.id }), 'Remind now after the email send');
    await settle(h);
    expect(again.reminded).toBe(1);
    expect(mailsTo(bob.email, afterSend).length, 'the reminder went by email').toBeGreaterThan(0);
    expect(h.fakes.sms.sent.length - smsMark, 'and no text').toBe(0);
  }, 10 * 60_000);
});
