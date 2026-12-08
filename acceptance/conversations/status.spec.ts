// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { byAssistant } from '../_support/email.ts';
import {
  INBOUND_EVENT,
  SEND_TOOLS,
  TEXTED_TOOLS,
  USER,
  V,
  entriesOf,
  eventsNaming,
  fresh,
  notificationsAbout,
  sms,
  smsTo,
  textIn,
  viewOnly,
  waitFor,
} from '../_support/messaging.ts';
import { done, forbidden, mentions, poll, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { STRANGER_TOOLS, stranger, talker } from './people.ts';

const WEEK = 7 * 24 * 3_600_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function get(h: Harness, expect: Expect, id: string, who = USER) {
  return done(expect, rest(h, who), V.ConversationGet, { id, markRead: false }, 'reading the conversation');
}

async function inSpam(h: Harness, expect: Expect, conversationId: string, body: string, what: string) {
  return poll(async () => (await entriesOf(h, expect, conversationId)).find((m) => m.body === body) ?? null, what);
}

async function textsAgain(h: Harness, expect: Expect, phone: string, contactId: string, until: (c: Awaited<ReturnType<typeof get>>) => boolean, what: string) {
  const body = fresh('me again');
  await textIn(h, expect, { from: phone, body }, 'the Contact texts again');
  const { message } = await waitFor(h, expect, contactId, (m) => m.body === body, 'the new text');
  const conversation = await poll(async () => {
    const now = await get(h, expect, message.conversationId);
    return until(now) ? now : null;
  }, what);
  return { message, conversation };
}

export const uses: BindingFile['uses'] = {
  'conversations.status.ac1': [...TEXTED_TOOLS, 'conversations.get', 'conversations.update', 'conversations.mark-read'],
  'conversations.status.ac2': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.status.ac3': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.status.ac4': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.status.ac5': [...TEXTED_TOOLS],
  'conversations.status.ac6': [...TEXTED_TOOLS, 'conversations.get', 'activity-log.undo'],
  'conversations.status.ac7': [...TEXTED_TOOLS],
  'conversations.spam.ac1': [...STRANGER_TOOLS, 'conversations.get', 'conversations.assign', 'notifications.list'],
  'conversations.spam.ac2': [...STRANGER_TOOLS, 'conversations.get'],
  'conversations.spam.ac3': [...TEXTED_TOOLS, 'tickets.create'],
  'conversations.spam.ac4': [...TEXTED_TOOLS, 'conversations.get', 'conversations.assign', 'notifications.list'],
  'conversations.spam.ac5': [...TEXTED_TOOLS, ...SEND_TOOLS],
};

export default {
  'conversations.status.ac1': async ({ h, expect }) => {
    const { conversation, message } = await talker(h, expect);
    await done(expect, rest(h, USER), V.MarkRead, { ids: [conversation.id] }, 'Sam reads it');
    const at = new Date(message.at);
    const days = ((8 - at.getUTCDay()) % 7) || 7;
    const monday = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + days, 9));
    const snoozed = await done(expect, rest(h, USER), V.ConversationUpdate, { id: conversation.id, snoozeUntil: monday.toISOString() }, 'snoozing it until Monday at 9am');
    expect.equal(snoozed.status, 'snoozed', 'it is snoozed');
    const open = async () => (await done(expect, rest(h, USER), V.ConversationList, { filter: { status: 'open' } }, 'listing open conversations')).conversations;
    expect.ok(!(await open()).some((c) => c.id === conversation.id), 'it leaves the open list');
    if (!h.engine) throw new Error('the harness has no clock to move');
    await h.engine.advance(monday.getTime() - Date.parse(message.at) + 60_000);
    const back = await poll(async () => {
      const now = await get(h, expect, conversation.id);
      return now.status === 'open' ? now : null;
    }, 'the conversation to return on Monday at 9am');
    expect.ok(back.unreadCount > 0, 'unread');
    expect.equal((await open())[0]?.id, conversation.id, 'at the top of the open list');
  },

  'conversations.status.ac2': async ({ h, expect }) => {
    const { contact, conversation, message } = await talker(h, expect);
    const snoozed = await done(expect, rest(h, USER), V.ConversationUpdate, { id: conversation.id, snoozeUntil: new Date(Date.parse(message.at) + WEEK).toISOString() }, 'snoozing until Monday');
    expect.equal(snoozed.status, 'snoozed', 'it is snoozed');
    await done(expect, rest(h, USER), V.MarkRead, { ids: [conversation.id] }, 'it was read');
    const back = await textsAgain(h, expect, contact.phone ?? '', contact.id, (c) => c.status === 'open', 'the conversation to return at once');
    expect.equal([back.conversation.snoozedUntil, back.conversation.unreadCount > 0], [null, true], 'it returns unread, and the snooze is cleared');
  },

  'conversations.status.ac3': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect, 'Bob');
    await done(expect, rest(h, USER), V.ConversationUpdate, { id: conversation.id, status: 'closed' }, "closing Bob's conversation");
    const back = await textsAgain(h, expect, contact.phone ?? '', contact.id, (c) => c.status === 'open', 'the conversation to reopen');
    expect.equal(back.message.conversationId, conversation.id, 'the same conversation reopens with the new message');
    expect.ok(back.conversation.unreadCount > 0, 'unread');
  },

  'conversations.status.ac4': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    await withRole(h, USER, viewOnly('conversations'), async () => {
      forbidden(expect, await rest(h, USER).call(V.ConversationUpdate.name, { id: conversation.id, status: 'closed' }), 'closing with view but not edit');
    });
    expect.equal((await get(h, expect, conversation.id)).status, 'open', 'it stays open');
  },

  'conversations.status.ac5': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const outcome = await rest(h, USER).call(V.ConversationUpdate.name, { id: conversation.id, snoozeUntil: new Date(Date.now() - 86_400_000).toISOString() });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'snoozing until yesterday', 'snoozeUntil'), ['future'], 'the error says the time must be in the future');
    expect.equal((await get(h, expect, conversation.id)).status, 'open', 'nothing changes');
  },

  'conversations.status.ac6': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const d = rest(h, USER);
    await done(expect, d, V.ConversationUpdate, { id: conversation.id, status: 'closed' }, "closing Ada's conversation");
    await undoLast(h, expect, d, conversation.id, 'undoing the close');
    expect.equal((await get(h, expect, conversation.id)).status, 'open', 'it is open again');
  },

  'conversations.status.ac7': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const closed = await done(expect, assistant, V.ConversationUpdate, { id: conversation.id, status: 'closed' }, 'the assistant closes it');
    expect.equal(closed.status, 'closed', 'it is closed');
    await byAssistant(h, expect, conversation.id, USER, 'the close');
  },

  'conversations.spam.ac1': async ({ h, expect }) => {
    const scam = await stranger(h, expect, undefined, fresh('You won a prize, click here'));
    await done(expect, rest(h, USER), V.Assign, { id: scam.conversation.id, assigneeId: userId(h, USER) }, 'Sam holds the conversation');
    const marked = await done(expect, rest(h, USER), V.MarkSpam, { id: scam.conversation.id }, 'marking it as spam');
    expect.equal(marked.status, 'spam', 'it moves to the spam view');
    const notes = await notificationsAbout(h, expect, USER, scam.conversation.id);
    const body = fresh('Last chance for your prize');
    await textIn(h, expect, { from: scam.phone, body }, 'the number texts again');
    const message = await inSpam(h, expect, scam.conversation.id, body, 'the next text');
    expect.equal((await get(h, expect, scam.conversation.id)).status, 'spam', 'the next SMS goes to the spam view');
    const view = await done(expect, rest(h, USER), V.ConversationList, { filter: { status: 'spam', contactId: scam.contact.id } }, 'opening the spam view');
    expect.ok(view.conversations.some((c) => c.id === scam.conversation.id), 'which lists the conversation');
    await pause(1_000);
    expect.equal(await notificationsAbout(h, expect, USER, scam.conversation.id), notes, 'with no Notification');
    expect.equal(await eventsNaming(h, message.id, INBOUND_EVENT), 0, 'and no inbound event');
  },

  'conversations.spam.ac2': async ({ h, expect }) => {
    const scam = await stranger(h, expect, undefined, fresh('Claim your refund now'));
    await withRole(h, USER, viewOnly('conversations'), async () => {
      forbidden(expect, await rest(h, USER).call(V.MarkSpam.name, { id: scam.conversation.id }), 'marking it as spam with view but not edit');
    });
    expect.equal((await get(h, expect, scam.conversation.id)).status, 'open', 'it stays in the inbox');
  },

  'conversations.spam.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect, 'Bob');
    const ticket = await done(expect, rest(h, USER), V.TicketCreate, { conversationId: conversation.id }, 'opening a Ticket');
    await done(expect, rest(h, USER), V.MarkSpam, { id: conversation.id }, 'marking a conversation with an open Ticket as spam');
    expect.equal((await get(h, expect, conversation.id)).openTicketId, ticket.id, 'the Ticket stays open');
  },

  'conversations.spam.ac4': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect, 'Bob');
    await done(expect, rest(h, USER), V.Assign, { id: conversation.id, assigneeId: userId(h, USER) }, 'Sam holds the conversation');
    await done(expect, rest(h, USER), V.MarkSpam, { id: conversation.id }, 'marking it as spam by mistake');
    const texts = [fresh('Hello?'), fresh('Anyone there?')];
    for (const body of texts) await textIn(h, expect, { from: contact.phone ?? '', body }, 'Bob texts');
    await inSpam(h, expect, conversation.id, texts[1] ?? '', "Bob's second text");
    const back = await done(expect, rest(h, USER), V.MarkNotSpam, { id: conversation.id }, 'marking it not spam');
    expect.equal(back.status, 'open', 'it returns to the inbox');
    const bodies = (await entriesOf(h, expect, conversation.id)).map((m) => m.body);
    expect.ok(texts.every((t) => bodies.includes(t)), 'with both new messages');
    const notes = await notificationsAbout(h, expect, USER, conversation.id);
    await textIn(h, expect, { from: contact.phone ?? '', body: fresh('Third time') }, 'Bob texts again');
    await poll(async () => ((await notificationsAbout(h, expect, USER, conversation.id)) > notes ? true : null), "Bob's next message to raise a Notification");
  },

  'conversations.spam.ac5': async ({ h, expect }) => {
    const { contact, conversation } = await talker(h, expect, 'Bob');
    await done(expect, rest(h, USER), V.MarkSpam, { id: conversation.id }, "marking Bob's conversation as spam");
    const mark = h.fakes.sms.sent.length;
    const message = await sms(h, expect, contact.id, fresh('Your order shipped'));
    expect.ok(message.status !== 'blocked', `it goes: ${message.statusDetail ?? ''}`);
    expect.equal(smsTo(h, mark, contact.phone ?? '').length, 1, 'the provider receives it, because a spam mark is not a consent withdrawal');
  },
} satisfies Bindings;
