// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as V from '../contracts/conversations.ts';
import type { In, Out } from '../contracts/shared.ts';
import { CAST_CHANNEL_TOOLS, connectCast } from './channels.ts';
import { fake, since, type InboundSms } from './fakes.ts';
import { NUMBER_TOOLS, number } from './phone.ts';
import { OWNER, done, notified, poll, rest, type RoleSpec } from './steps.ts';

export { V };

export type ChannelAccount = Out<typeof V.ChannelAccountList>['channelAccounts'][number];
export type Message = Out<typeof V.MessageGet>;
export type Conversation = Out<typeof V.ConversationGet>;

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';

const EVERY = ['view', 'create', 'edit', 'delete', 'export', 'send'] as const;
const MESSAGING = ['contacts', 'notes', 'tasks', 'conversations', 'tickets', 'phone', 'email'] as const;

export function without(module: string, actions: readonly string[], settings: readonly string[] = []): RoleSpec {
  const rights: Record<string, readonly string[]> = {};
  for (const m of MESSAGING) rights[m] = [...EVERY, ...(settings.includes(m) ? ['manage-settings'] : [])];
  rights[module] = (rights[module] ?? EVERY).filter((action) => !actions.includes(action));
  return { rights };
}

export function viewOnly(module: string): RoleSpec {
  return without(module, EVERY.filter((a) => a !== 'view'));
}

export const NO_SEND_LIMIT = "needs a Grant with the Send limit on, and the harness's Grants have no Send limit setting yet";
export const NO_WORKER =
  'needs a message, timer or job to go off at a later time (a scheduled send, a snooze, an SLA timer, a retry), and the harness runs no worker and has no clock it can move';
export const NO_BROWSER =
  'checks what a page shows or does (a sandboxed frame, a widget, a softphone, a button), and the harness drives no browser yet';
export const NO_RECIPIENT = 'acts as the recipient of an email following a link in it, and the harness has no recipient session yet';

export const ACCOUNT_TOOLS = ['channel-accounts.list', ...NUMBER_TOOLS, ...CAST_CHANNEL_TOOLS] as const;

const CAST_NUMBERS: Record<string, { subAccount: string; number: string }> = {
  'Acme main number': { subAccount: 'Acme', number: '+12025550100' },
  'Acme sales number': { subAccount: 'Acme', number: '+13125550100' },
  'Birch main number': { subAccount: 'Birch', number: '+12025550200' },
};

export function numberOf(name: string): string {
  const found = CAST_NUMBERS[name];
  if (!found) throw new Error(`the seed's cast has no number "${name}"`);
  return found.number;
}

export async function channelAccount(h: Harness, expect: Expect, name: string): Promise<ChannelAccount> {
  const subAccount = name.startsWith('Birch') ? 'Birch' : 'Acme';
  const list = await done(expect, rest(h, OWNER, subAccount), V.ChannelAccountList, {}, 'listing Channel accounts');
  const found = list.channelAccounts.find((account) => account.name === name);
  if (found) return found;
  return name in CAST_NUMBERS ? number(h, expect, name) : connectCast(h, expect, name);
}

export const SEND_TOOLS = [...ACCOUNT_TOOLS] as const;

export async function send(
  h: Harness,
  expect: Expect,
  input: In<typeof V.Send>,
  what: string,
  d: Driver = rest(h, USER),
): Promise<Message> {
  return done(expect, d, V.Send, input, what);
}

export async function sms(h: Harness, expect: Expect, contactId: string, body: string, from = 'Acme main number', d?: Driver): Promise<Message> {
  const account = await channelAccount(h, expect, from);
  return send(h, expect, { contactId, channel: 'sms', channelAccountId: account.id, body }, `sending an SMS from ${from}`, d);
}

export const READ_TOOLS = ['conversations.list', 'conversations.messages.list'] as const;

export async function conversationsOf(h: Harness, expect: Expect, contactId: string, who = USER, subAccount = 'Acme'): Promise<Conversation[]> {
  const list = await done(expect, rest(h, who, subAccount), V.ConversationList, { filter: { contactId } }, `${who} lists the Contact's conversations`);
  return list.conversations;
}

export async function entriesOf(h: Harness, expect: Expect, conversationId: string, who = USER, subAccount = 'Acme'): Promise<Message[]> {
  const out: Message[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await done(
      expect,
      rest(h, who, subAccount),
      V.MessageList,
      { conversationId, limit: 200, ...(cursor ? { cursor } : {}) },
      'listing the conversation',
    );
    out.push(...page.messages);
    if (!page.cursor) return out;
    cursor = page.cursor;
  }
}

export async function waitFor(
  h: Harness,
  expect: Expect,
  contactId: string,
  match: (message: Message) => boolean,
  what: string,
  ms = 10_000,
  who = USER,
): Promise<{ conversation: Conversation; message: Message }> {
  return poll(async () => {
    for (const conversation of await conversationsOf(h, expect, contactId, who)) {
      const message = (await entriesOf(h, expect, conversation.id, who)).find(match);
      if (message) return { conversation, message };
    }
    return null;
  }, what, ms);
}

export async function textIn(h: Harness, expect: Expect, message: Omit<InboundSms, 'to'> & { to?: string }, what: string): Promise<number> {
  const result = await fake(h, 'sms').receive({ to: numberOf('Acme main number'), ...message });
  expect.ok(result.status >= 200 && result.status < 300, `${what}: the API accepted the webhook (status ${result.status})`);
  return result.status;
}

export async function texted(h: Harness, expect: Expect, contact: { id: string; phone: string | null }, body: string, to = 'Acme main number'): Promise<{ conversation: Conversation; message: Message }> {
  if (!contact.phone) throw new Error('the Contact has no phone to text from');
  await channelAccount(h, expect, to);
  await textIn(h, expect, { from: contact.phone, to: numberOf(to), body }, `the Contact texts ${to}`);
  return waitFor(h, expect, contact.id, (m) => m.direction === 'inbound' && m.body === body, `the inbound text '${body}'`);
}

export function smsTo(h: Harness, mark: number, to: string): ReturnType<typeof since<Harness['fakes']['sms']['sent'][number]>> {
  return since(h.fakes.sms.sent, mark).filter((message) => message.to === to);
}

export function asWritten(text: string, options: { first: boolean }): string {
  if (!options.first) return text;
  const at = text.lastIndexOf('\n\n');
  const footer = at === -1 ? '' : text.slice(at + 2);
  return /\bstop\b/i.test(footer) ? text.slice(0, at) : `${text} [no first-text footer saying how to opt out]`;
}

export async function waitMessage(h: Harness, expect: Expect, id: string, until: (message: Message) => boolean, what: string, who = USER, ms = 10_000): Promise<Message> {
  return poll(async () => {
    const message = await done(expect, rest(h, who), V.MessageGet, { id }, 'reading the message');
    return until(message) ? message : null;
  }, what, ms);
}

export const TEXTED_TOOLS = ['contacts.create', ...ACCOUNT_TOOLS, ...READ_TOOLS] as const;

let texts = 0;
const phoneBase = 2_000_000 + Math.floor(Math.random() * 7_000_000);

export function freshPhone(): string {
  return `+1628${String(phoneBase + ++texts).padStart(7, '0')}`;
}

export function fresh(text: string): string {
  return `${text} (${Date.now().toString(36)}${++texts})`;
}

export async function notificationsAbout(h: Harness, expect: Expect, who: string, id: string): Promise<number> {
  return notified(h, expect, who, id);
}

export const INBOUND_EVENT = 'conversations.message.received';

export async function eventsNaming(h: Harness, id: string, type: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>(
    "SELECT count(*) AS n FROM outbox_events WHERE kind = 'business' AND event_type = $2 AND data::text LIKE '%' || $1 || '%'",
    [id, type],
  );
  return Number(rows[0]?.n ?? 0);
}
