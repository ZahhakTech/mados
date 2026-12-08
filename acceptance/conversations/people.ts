// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, V, channelAccount, fresh, freshPhone, textIn, texted, waitFor, type Conversation, type Message } from '../_support/messaging.ts';
import { C, OWNER, cast, done, poll, rest, type Contact } from '../_support/steps.ts';

let numbers = 0;

export { freshPhone };

export async function person(h: Harness, expect: Expect, name = 'Ada Lovelace', ownEmail = false): Promise<Contact> {
  const first = (name.split(' ')[0] ?? 'ada').toLowerCase();
  return cast(h, expect, name, { phone: freshPhone(), ...(ownEmail ? { email: `${first}.${Date.now().toString(36)}${++numbers}@example.com` } : {}) });
}

export async function talker(
  h: Harness,
  expect: Expect,
  name = 'Ada Lovelace',
  body = fresh('hello'),
): Promise<{ contact: Contact; conversation: Conversation; message: Message }> {
  const contact = await person(h, expect, name);
  return { contact, ...(await texted(h, expect, contact, body)) };
}

export const TICKET_TOOLS = ['tickets.create'] as const;

export async function ticket(h: Harness, expect: Expect, body = fresh('my order arrived broken')) {
  const talk = await talker(h, expect, 'Ada Lovelace', body);
  const opened = await done(expect, rest(h, 'Sam'), V.TicketCreate, { conversationId: talk.conversation.id }, 'opening a Ticket from the conversation');
  return { ...talk, ticket: opened };
}

export const STRANGER_TOOLS = ['contacts.list', ...ACCOUNT_TOOLS, ...READ_TOOLS] as const;

export async function stranger(h: Harness, expect: Expect, phone = freshPhone(), body = fresh('hello')) {
  await channelAccount(h, expect, 'Acme main number');
  await textIn(h, expect, { from: phone, body }, `${phone} texts Acme main number`);
  const contact = await poll(async () => {
    const list = await done(expect, rest(h, OWNER), C.ContactList, { filter: { field: 'phone', op: 'is', value: phone } }, 'finding the Contact by phone');
    return list.contacts[0] ?? null;
  }, `a Contact for ${phone}`);
  const found = await waitFor(h, expect, contact.id, (m) => m.direction === 'inbound' && m.body === body, `the text from ${phone}`);
  return { phone, contact, ...found };
}

export async function unreadMany(h: Harness, expect: Expect, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push((await stranger(h, expect)).conversation.id);
  return ids;
}
