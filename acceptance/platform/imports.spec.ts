// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as K from '../contracts/calendars.ts';
import * as CS from '../contracts/consent.ts';
import * as I from '../contracts/imports.ts';
import * as P from '../contracts/payments.ts';
import { calendar } from '../_support/calendars.ts';
import { fake } from '../_support/fakes.ts';
import { READ_TOOLS, SEND_TOOLS, channelAccount, conversationsOf, entriesOf, freshPhone, send, smsTo } from '../_support/messaging.ts';
import { ADMIN, C, ada, bob, call, done, entries, mentions, poll, refused, rest } from '../_support/steps.ts';
import { W, notEnrolled, trigger } from '../_support/workflows.ts';
import { LISTEN_TOOLS, listening } from '../workflows/helpers-triggers.ts';

const USER = 'Acme User';
const SAM = 'Sam';
const DAY = 86_400_000;
const TOOLS = ['imports.start', 'imports.get', 'contacts.create', ...READ_TOOLS];

function historyFile(body: Record<string, unknown>, name = 'history.json') {
  return { name, contentBase64: Buffer.from(JSON.stringify({ format: 'history', version: 1, source: 'OtherCRM', ...body })).toString('base64') };
}

async function imported(h: Harness, expect: Expect, file: { name: string; contentBase64: string }) {
  const started = await done(expect, rest(h, ADMIN), I.ImportStart, { file, source: 'OtherCRM' }, 'starting the import');
  return poll(async () => {
    await h.engine?.settle();
    const now = await done(expect, rest(h, ADMIN), I.ImportGet, { id: started.id }, 'reading the import');
    return now.status === 'finished' ? now : null;
  }, 'the import finishing', 60_000);
}

function sentTo(h: Harness, marks: { mails: number; texts: number }, who: { email?: string | null; phone?: string | null }): string[] {
  const email = (who.email ?? '').toLowerCase();
  return [
    ...fake(h, 'email').sent.slice(marks.mails).filter((m) => email !== '' && JSON.stringify((m as { to?: unknown }).to ?? '').toLowerCase().includes(email)).map((m) => `email: ${String((m as { subject?: unknown }).subject)}`),
    ...h.fakes.sms.sent.slice(marks.texts).filter((m) => who.phone != null && m.to === who.phone).map((m) => `SMS: ${m.body}`),
  ];
}

const marksOf = (h: Harness) => ({ mails: fake(h, 'email').sent.length, texts: h.fakes.sms.sent.length });


export const uses: BindingFile['uses'] = {
  'platform.import.history.ac1': TOOLS,
  'platform.import.history.ac2': [...TOOLS, ...LISTEN_TOOLS, 'calendars.create', 'calendars.bookings.list'],
  'platform.import.history.ac3': [...TOOLS, ...SEND_TOOLS, 'conversations.send', 'consent.list'],
  'platform.import.history.ac4': [...TOOLS, 'payments.transactions.list'],
  'platform.import.history.ac5': TOOLS,
  'platform.import.history.ac6': TOOLS,
  'platform.import.history.ac7': [...TOOLS, 'imports.remove'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'platform.import.history.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const email = a.email ?? '';
    const at = ['2026-03-04T10:00:00.000Z', '2026-03-05T16:30:00.000Z'];
    const mails = fake(h, 'email').sent.length;
    const texts = h.fakes.sms.sent.length;
    const done1 = await imported(
      h,
      expect,
      historyFile({
        messages: [
          { contact: { email, name: 'Ada Lovelace' }, channel: 'email', direction: 'inbound', subject: 'Quote', body: 'Could you send me a quote?', at: at[0] },
          { contact: { email }, channel: 'email', direction: 'inbound', subject: 'Re: Quote', body: 'Thanks, that works for me.', at: at[1] },
        ],
      }),
    );
    expect.equal([done1.written, done1.byKind.message], [2, 2], `both messages are written (${JSON.stringify(done1.problems)})`);
    const [conversation] = await conversationsOf(h, expect, a.id);
    const shown = conversation ? (await entriesOf(h, expect, conversation.id)).filter((m) => m.kind === 'message') : [];
    const bodies = shown.map((m) => [m.body, new Date(m.at).toISOString()]);
    expect.equal(bodies, [['Could you send me a quote?', at[0]], ['Thanks, that works for me.', at[1]]], "Ada's conversation shows the messages with their original dates");
    const toAda = [
      ...fake(h, 'email').sent.slice(mails).filter((m) => JSON.stringify((m as { to?: unknown }).to ?? '').toLowerCase().includes(email.toLowerCase())).map((m) => `email: ${String((m as { subject?: unknown }).subject)}`),
      ...h.fakes.sms.sent.slice(texts).filter((m) => a.phone !== null && m.to === a.phone).map((m) => `SMS: ${m.body}`),
    ];
    expect.equal(toAda, [], 'nothing is sent to Ada');
    const log = await entries(h, shown.map((m) => m.id).concat(conversation ? [conversation.id] : []));
    expect.ok(log.length > 0 && log.every((e) => e.principalKind === 'import'), `the Activity log names the Import (${JSON.stringify(log.map((e) => [e.action, e.principalKind]))})`);
  },

  'platform.import.history.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const cal = await calendar(h, expect, `Consults ${Date.now().toString(36)}`);
    const wf = await listening(h, expect, `New booking ${Date.now().toString(36)}`, trigger(W.TRIGGERS.appointmentBooked, { calendarId: cal.id }));
    const startsAt = new Date(h.clock.now() + 14 * DAY).toISOString().slice(0, 13) + ':00:00.000Z';
    const marks = marksOf(h);
    const finished = await imported(h, expect, historyFile({ bookings: [{ contact: { email: b.email ?? '' }, calendar: cal.name, startsAt, endsAt: new Date(Date.parse(startsAt) + 30 * 60_000).toISOString(), status: 'Scheduled', title: 'Consult' }] }));
    expect.equal([finished.written, finished.byKind.booking], [1, 1], `the booking is written (${JSON.stringify(finished.problems)})`);
    const listed = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'all', calendarIds: [cal.id], limit: 50 }, "listing the Calendar's bookings");
    const booked = listed.bookings.filter((x) => x.contactId === b.id);
    expect.equal(booked.map((x) => new Date(x.start).toISOString()), [startsAt], "Bob's future booking exists at its time");
    await h.clock.advance(60_000);
    expect.equal(sentTo(h, marks, b), [], 'no confirmation or reminder is sent to Bob');
    await notEnrolled(h, expect, wf.id, b.id, 'the import wrote a booking: the workflow does not start');
  },

  'platform.import.history.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const charges = h.fakes.payments.sent.length;
    const paidAt = '2026-02-01T12:00:00.000Z';
    const finished = await imported(h, expect, historyFile({ payments: [{ contact: { email: a.email ?? '' }, amount: 49.5, currency: 'usd', paidAt, description: 'Gold plan', number: `INV-${Date.now().toString(36)}` }] }));
    expect.equal([finished.written, finished.byKind.payment], [1, 1], `the payment is written (${JSON.stringify(finished.problems)})`);
    const listed = await done(expect, rest(h, ADMIN), P.TransactionList, { contactId: a.id, limit: 50 }, "listing Ada's payments");
    const shown = listed.transactions.map((t) => [t.kind, t.amount.amountMicros, t.amount.currency.toUpperCase(), t.status, new Date(t.at).toISOString()]);
    expect.equal(shown, [['payment', 49_500_000, 'USD', 'succeeded', paidAt]], 'the paid invoice shows as a past payment on its date');
    expect.equal(h.fakes.payments.sent.length - charges, 0, 'no card is charged');
  },

  'platform.import.history.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const email = a.email ?? '';
    const finished = await imported(
      h,
      expect,
      historyFile({ messages: [{ contact: { email }, channel: 'email', direction: 'inbound', subject: 'Hours', body: 'Are you open on Sunday?', at: '2026-01-10T09:00:00.000Z' }] }),
    );
    expect.equal(finished.byKind.message, 1, `the message is written (${JSON.stringify(finished.problems)})`);
    await h.clock.advance(DAY);
    const marks = marksOf(h);
    const removed = await done(expect, rest(h, ADMIN), I.ImportRemove, { id: finished.id }, 'removing yesterday\'s import as a batch');
    expect.equal(removed.status, 'removed', 'the import is removed');
    await h.engine?.settle();
    const [conversation] = await conversationsOf(h, expect, a.id);
    const shown = conversation ? (await entriesOf(h, expect, conversation.id)).filter((m) => m.kind === 'message').map((m) => m.body) : [];
    expect.equal(shown, [], "the imported message goes to the trash: Ada's conversation no longer shows it");
    expect.equal(sentTo(h, marks, a), [], 'nothing is sent');
  },

  'platform.import.history.ac5': async ({ h, expect }) => {
    refused(expect, await call(rest(h, USER), I.ImportStart, { file: historyFile({ messages: [] }) }), 'forbidden', 'a User starting an import');
  },

  'platform.import.history.ac6': async ({ h, expect }) => {
    const file = { name: 'history.xlsx', contentBase64: Buffer.from('PK\u0003\u0004 not a history file').toString('base64') };
    const message = refused(expect, await call(rest(h, ADMIN), I.ImportStart, { file }), 'invalid_input', 'an import of an XLSX file', 'file');
    mentions(expect, message, ['XLSX'], 'the error names the format');
  },

  'platform.import.history.ac3': async ({ h, expect }) => {
    const phone = freshPhone();
    const main = await channelAccount(h, expect, 'Acme main number');
    const finished = await imported(h, expect, historyFile({ optOuts: [{ contact: { phone }, channel: 'sms', at: new Date(h.clock.now() - 30 * DAY).toISOString() }] }));
    expect.equal([finished.written, finished.byKind.optOut], [1, 1], `the opt-out is written (${JSON.stringify(finished.problems)})`);
    const cy = await done(expect, rest(h, SAM), C.ContactCreate, { firstName: 'Cy', phone }, 'adding Cy');
    const ledger = await done(expect, rest(h, SAM), CS.ConsentList, { contactId: cy.id, limit: 50 }, "reading Cy's consent ledger");
    const optOut = ledger.entries.find((e) => e.kind === 'withdrawal');
    const mark = h.fakes.sms.sent.length;
    const texted = await send(h, expect, { contactId: cy.id, channel: 'sms', channelAccountId: main.id, body: 'Hi Cy, are you free tomorrow?' }, 'Sam texts Cy');
    expect.equal(texted.status, 'blocked', `the SMS is blocked by the imported opt-out (${texted.statusDetail}; opt-out on file: ${JSON.stringify(optOut ? { channel: optOut.channel, purpose: optOut.purpose, source: optOut.source } : null)})`);
    expect.equal(smsTo(h, mark, phone).length, 0, 'nothing reaches the provider');
    expect.ok(optOut !== undefined && /import/i.test(optOut.source) && /OtherCRM/.test(`${optOut.note ?? ''} ${optOut.source}`), `the opt-out's source names the import (${JSON.stringify(optOut ?? ledger.entries).slice(0, 300)})`);
  },
} satisfies Bindings;

export const failing: Bindings = {};
