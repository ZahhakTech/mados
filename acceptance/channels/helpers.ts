// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CH from '../contracts/channels.ts';
import { CHANNEL_TOOLS, castAccount, credentials, handle, unique, writeIn, type NetworkKey } from '../_support/channels.ts';
import type { ChannelInbound, ChannelSend } from '../_support/fakes-channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, entriesOf, type ChannelAccount, type Conversation, type Message } from '../_support/messaging.ts';
import { BIRCH_ADMIN, OWNER, done, poll, rest } from '../_support/steps.ts';
import { VISITOR_TOOLS, visitorChat } from '../_support/visitor-chat.ts';

export { CH };

export const WA = 'Acme WhatsApp';
export const FB = 'Acme Facebook page';
export const IG = 'Acme Instagram';
export const TG = 'Acme Telegram bot';
export const TT = 'Acme TikTok';
export const WIDGET = 'Acme chat widget';
export const BIRCH_WA = 'Birch WhatsApp';
export const BIRCH_FB = 'Birch Facebook page';
export const BIRCH_TG = 'Birch Telegram bot';

export const NETWORKS: readonly { key: NetworkKey; account: string; channel: string }[] = [
  { key: 'whatsapp', account: WA, channel: 'whatsapp' },
  { key: 'facebook', account: FB, channel: 'facebook' },
  { key: 'instagram', account: IG, channel: 'instagram' },
  { key: 'telegram', account: TG, channel: 'telegram' },
  { key: 'tiktok', account: TT, channel: 'tiktok' },
];

let phones = 0;
export function person(key: NetworkKey): string {
  return key === 'whatsapp' ? `+1202555${String(7000 + (++phones % 1000)).padStart(4, '0')}` : handle(key);
}

export const WRITE_TOOLS: readonly string[] = [...CHANNEL_TOOLS];
export const SIX_TOOLS: readonly string[] = [...CHANNEL_TOOLS, ...VISITOR_TOOLS];
export const REPLY_TOOLS: readonly string[] = [...CHANNEL_TOOLS, 'conversations.send', 'conversations.messages.get'];

const BIRCH: Record<string, { channel: 'whatsapp' | 'facebook' | 'telegram'; address?: string }> = {
  [BIRCH_WA]: { channel: 'whatsapp', address: '+12025550202' },
  [BIRCH_FB]: { channel: 'facebook' },
  [BIRCH_TG]: { channel: 'telegram' },
};

export async function birchAccount(h: Harness, expect: Expect, name: string): Promise<ChannelAccount> {
  const cast = BIRCH[name];
  if (!cast) throw new Error(`the seed's cast has no Birch Channel account "${name}"`);
  const list = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ChannelAccountList, {}, "listing Birch's Channel accounts");
  const found = list.channelAccounts.find((a) => a.name === name && a.status !== 'disconnected');
  if (found) return found;
  const creds = cast.channel === 'telegram' ? { token: fake(h, 'telegram').token(name) } : { code: fake(h, cast.channel).signIn({ name, ...(cast.address ? { address: cast.address } : {}) }) };
  const out = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ChannelAccountConnect, { channel: cast.channel, name, credentials: creds }, `connecting ${name}`);
  const made = out.connected.find((a) => a.name === name);
  if (!made) throw new Error(`connecting ${name} gave no account of that name`);
  return made;
}

export async function writeInBirch(h: Harness, expect: Expect, key: NetworkKey, inbound: ChannelInbound): Promise<{ account: ChannelAccount; conversation: Conversation; message: Message }> {
  const account = await birchAccount(h, expect, inbound.account);
  const result = await fake(h, key).receive(inbound);
  expect.ok(result.status >= 200 && result.status < 300, `the API accepted ${inbound.account}'s webhook (status ${result.status})`);
  const found = await poll(async () => {
    const list = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.ConversationList, { filter: { channelAccountId: account.id }, limit: 100 }, "listing Birch's conversations");
    for (const conversation of list.conversations) {
      const page = await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), V.MessageList, { conversationId: conversation.id, limit: 200 }, 'reading the conversation');
      const message = page.messages.find((m) => m.direction === 'inbound' && m.body === inbound.body);
      if (message) return { conversation, message };
    }
    return null;
  }, `'${inbound.body}' in Birch's inbox`);
  return { account, ...found };
}

export interface WroteIn {
  channel: string;
  account: ChannelAccount;
  conversation: Conversation;
  from: string;
  body: string;
  key: NetworkKey | 'chat';
}

export async function chatIn(h: Harness, expect: Expect, body: string, device?: string): Promise<WroteIn & { visitor: { id: string; device: string } }> {
  const account = await castAccount(h, expect, WIDGET);
  const chat = visitorChat(h);
  const visitor = await chat.open(WIDGET, device);
  const result = await chat.write(visitor, body);
  expect.equal(result.status, 200, 'the widget took the visitor\'s message');
  const conversation = await poll(async () => {
    const list = await done(expect, rest(h, USER), V.ConversationList, { filter: { channelAccountId: account.id }, limit: 100 }, 'listing the widget\'s chats');
    return list.conversations.find((c) => c.lastMessage?.body === body) ?? null;
  }, `the chat '${body}' in the inbox`);
  return { channel: 'live-chat', account, conversation, from: visitor.id, body, key: 'chat', visitor };
}

export async function networkIn(h: Harness, expect: Expect, key: NetworkKey, account: string, extra: Partial<ChannelInbound> = {}): Promise<WroteIn> {
  const from = extra.from ?? person(key);
  const body = extra.body ?? unique(`hello on ${key}`);
  const wrote = await writeIn(h, expect, key, { account, from, body, ...extra });
  return { channel: key, account: wrote.account, conversation: wrote.conversation, from, body, key };
}

export async function writeOnEvery(h: Harness, expect: Expect): Promise<WroteIn[]> {
  const out: WroteIn[] = [];
  for (const n of NETWORKS) out.push(await networkIn(h, expect, n.key, n.account));
  out.push(await chatIn(h, expect, unique('hello on the chat widget')));
  return out;
}

export function sentTo(h: Harness, key: NetworkKey, mark: number, to: string): ChannelSend[] {
  return fake(h, key).sent.slice(mark).filter((s) => s.to === to);
}

export function mark(h: Harness, key: NetworkKey): number {
  return fake(h, key).sent.length;
}

export async function messageNow(h: Harness, expect: Expect, id: string, who = USER, subAccount = 'Acme'): Promise<Message> {
  return done(expect, rest(h, who, subAccount), V.MessageGet, { id }, 'reading the message');
}

export async function recover(h: Harness): Promise<void> {
  if (!h.engine) throw new Error('the acceptance harness boots with the engine, whose clock recovery needs');
  await h.engine.advance(5 * 60_000);
}

export async function accountPage(h: Harness, expect: Expect, id: string, who = OWNER, subAccount = 'Acme') {
  return done(expect, rest(h, who, subAccount), CH.ChannelAccountGet, { id }, 'reading the Channel account');
}

export const BUSINESS_APP_TOOLS: readonly string[] = ['channel-accounts.list', 'channel-accounts.connect', 'channel-accounts.disconnect', 'channel-accounts.get'];

export async function businessAppNumber(h: Harness, expect: Expect): Promise<ChannelAccount> {
  const list = await done(expect, rest(h, OWNER), V.ChannelAccountList, { channel: 'whatsapp' }, 'listing WhatsApp numbers');
  for (const account of list.channelAccounts.filter((a) => a.name === WA && a.status !== 'disconnected')) {
    if ((await accountPage(h, expect, account.id)).businessApp) return account;
    await done(expect, rest(h, OWNER), V.ChannelAccountDisconnect, { id: account.id }, 'disconnecting Acme WhatsApp to connect it keeping the business app');
  }
  const out = await done(expect, rest(h, OWNER), V.ChannelAccountConnect, { channel: 'whatsapp', name: WA, credentials: credentials(h, WA, { businessApp: true }) }, 'connecting Acme WhatsApp keeping the business app');
  const made = out.connected.find((a) => a.name === WA);
  if (!made) throw new Error('connecting Acme WhatsApp gave no account of that name');
  return made;
}

export { credentials, entriesOf };
