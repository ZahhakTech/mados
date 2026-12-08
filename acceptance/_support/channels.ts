// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import * as V from '../contracts/conversations.ts';
import * as PL from '../contracts/platform.ts';
import type { In, Out } from '../contracts/shared.ts';
import type { ChannelFakes, ChannelInbound, SignInAccount } from './fakes-channels.ts';
import { fake } from './fakes.ts';
import type { ChannelAccount, Conversation, Message } from './messaging.ts';
import { ADMIN, OWNER, done, poll, rest } from './steps.ts';

export const CAST_CHANNEL_TOOLS: readonly string[] = ['channel-accounts.list', 'channel-accounts.connect'];

export const CHANNEL_TOOLS: readonly string[] = [...CAST_CHANNEL_TOOLS, 'conversations.list', 'conversations.messages.list'];

export const RECONNECT_TOOLS: readonly string[] = [...CAST_CHANNEL_TOOLS, 'channel-accounts.disconnect'];

export type NetworkKey = Exclude<keyof ChannelFakes, 'chat' | 'appChannel'>;

interface CastChannel {
  channel: In<typeof V.ChannelAccountConnect>['channel'];
  key: NetworkKey | 'chat';
  account?: Omit<SignInAccount, 'name'>;
}

const CAST: Record<string, CastChannel> = {
  'Acme WhatsApp': { channel: 'whatsapp', key: 'whatsapp', account: { address: '+12025550102' } },
  'Acme Facebook page': { channel: 'facebook', key: 'facebook', account: { linked: [{ name: 'Acme Instagram', kind: 'professional' }] } },
  'Acme Instagram': { channel: 'instagram', key: 'instagram', account: { kind: 'professional' } },
  'Acme Telegram bot': { channel: 'telegram', key: 'telegram' },
  'Acme TikTok': { channel: 'tiktok', key: 'tiktok', account: { kind: 'business', country: 'US' } },
  'Acme chat widget': { channel: 'live-chat', key: 'chat' },
};

async function live(h: Harness, expect: Expect): Promise<ChannelAccount[]> {
  const list = await done(expect, rest(h, OWNER, 'Acme'), V.ChannelAccountList, {}, 'listing Acme\'s Channel accounts');
  return list.channelAccounts.filter((account) => account.status !== 'disconnected');
}

async function connect(h: Harness, expect: Expect, input: In<typeof V.ChannelAccountConnect>, what: string): Promise<Out<typeof V.ChannelAccountConnect>> {
  return done(expect, rest(h, OWNER, 'Acme'), V.ChannelAccountConnect, input, what);
}

export function credentials(h: Harness, name: string, account: Partial<SignInAccount> = {}): Record<string, string> {
  const cast = CAST[name];
  if (!cast) throw new Error(`the seed's cast has no Channel account "${name}"`);
  if (cast.key === 'chat') return {};
  if (cast.key === 'telegram') return { token: fake(h, 'telegram').token(name) };
  return { code: fake(h, cast.key).signIn({ name, ...cast.account, ...account }) };
}

export async function connectCast(h: Harness, expect: Expect, name: string): Promise<ChannelAccount> {
  const cast = CAST[name];
  if (!cast) throw new Error(`the seed's cast has no Channel account "${name}"`);
  const now = await live(h, expect);
  const existing = now.find((account) => account.name === name);
  if (existing) return existing;
  if (name === 'Acme Instagram' && !now.some((account) => account.name === 'Acme Facebook page')) {
    await connectCast(h, expect, 'Acme Facebook page');
    const linked = (await live(h, expect)).find((account) => account.name === name);
    if (linked) return linked;
  }
  const includeLinked = name === 'Acme Facebook page' && !now.some((account) => account.name === 'Acme Instagram');
  const out = await connect(h, expect, { channel: cast.channel, name, credentials: credentials(h, name), includeLinked }, `connecting ${name}`);
  const found = out.connected.find((account) => account.name === name);
  if (!found) throw new Error(`connecting ${name} gave no account of that name: ${JSON.stringify(out.connected.map((a) => a.name))}`);
  return found;
}

export async function castAccount(h: Harness, expect: Expect, name: string): Promise<ChannelAccount> {
  return (await live(h, expect)).find((account) => account.name === name) ?? connectCast(h, expect, name);
}

export async function reconnect(h: Harness, expect: Expect, name: string): Promise<ChannelAccount> {
  for (const account of (await live(h, expect)).filter((a) => a.name === name)) {
    await done(expect, rest(h, OWNER, 'Acme'), V.ChannelAccountDisconnect, { id: account.id }, `disconnecting the spent ${name}`);
  }
  return connectCast(h, expect, name);
}

let people = 0;

export function handle(prefix = 'person'): string {
  return `${prefix}-${Date.now().toString(36)}-${++people}`;
}

export function unique(text: string): string {
  return `${text} #${Date.now().toString(36)}${++people}`;
}

export function ago(hours: number): string {
  return new Date(Date.now() - hours * 3_600_000).toISOString();
}

export async function writeIn(
  h: Harness,
  expect: Expect,
  key: NetworkKey,
  inbound: ChannelInbound,
  who = 'Sam',
): Promise<{ account: ChannelAccount; conversation: Conversation; message: Message; externalId: string }> {
  const account = await castAccount(h, expect, inbound.account);
  const result = await fake(h, key).receive(inbound);
  expect.ok(result.status >= 200 && result.status < 300, `the API accepted ${inbound.account}'s webhook (status ${result.status})`);
  const found = await poll(async () => {
    const list = await done(expect, rest(h, who), V.ConversationList, { filter: { channelAccountId: account.id }, limit: 100 }, 'listing the account\'s conversations');
    for (const conversation of list.conversations) {
      const page = await done(expect, rest(h, who), V.MessageList, { conversationId: conversation.id, limit: 200 }, 'reading the conversation');
      const message = page.messages.find((m) => m.direction === 'inbound' && m.body === inbound.body);
      if (message) return { conversation, message };
    }
    return null;
  }, `'${inbound.body}' in the inbox`);
  return { account, ...found, externalId: result.externalId };
}

export async function entries(h: Harness, expect: Expect, conversationId: string, who = 'Sam'): Promise<Message[]> {
  return (await done(expect, rest(h, who), V.MessageList, { conversationId, limit: 200 }, 'reading the conversation')).messages;
}

export async function attention(h: Harness, expect: Expect, words: readonly string[], what: string, who = ADMIN): Promise<void> {
  const data = await done(expect, rest(h, who), PL.NeedsAttentionList, {}, `${what}: reading Needs attention`);
  const text = JSON.stringify(data).toLowerCase();
  for (const word of words) expect.ok(text.includes(word.toLowerCase()), `${what}: Needs attention mentions "${word}"`);
}

export async function eventsAbout(h: Harness, id: string): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*) AS n FROM outbox_events WHERE kind = 'business' AND data::text LIKE '%' || $1 || '%'", [id]);
  return Number(rows[0]?.n ?? 0);
}

export async function consented(h: Harness, expect: Expect, contactId: string, phone: string, purpose: string, channel = 'whatsapp'): Promise<void> {
  await done(
    expect,
    rest(h, ADMIN),
    CS.ConsentRecord,
    { contactId, destination: { phone }, channel, purpose, source: 'acceptance step', wording: 'Yes, message me on WhatsApp about my orders.' },
    `recording ${purpose} consent on ${channel}`,
  );
}

export const TEMPLATE_TOOLS: readonly string[] = [...CAST_CHANNEL_TOOLS, 'whatsapp-templates.list', 'whatsapp-templates.create'];

export type Template = Out<typeof V.TemplateList>['templates'][number];

export async function template(h: Harness, expect: Expect, name: string, category: Template['category'] = 'utility'): Promise<Template> {
  const account = await castAccount(h, expect, 'Acme WhatsApp');
  const find = async () => (await done(expect, rest(h, ADMIN), V.TemplateList, { channelAccountId: account.id }, 'listing templates')).templates.find((t) => t.name === name);
  const found = await find();
  if (found?.status === 'approved') return found;
  if (!found) {
    await done(
      expect,
      rest(h, ADMIN),
      V.TemplateCreate,
      { channelAccountId: account.id, name, category, body: 'Hi {{1}}, your order is ready', variables: [{ name: '1', sample: 'Ada' }] },
      `creating the template ${name}`,
    );
  }
  await fake(h, 'whatsapp').review(name, { approve: true });
  return poll(async () => {
    const now = await find();
    return now?.status === 'approved' ? now : null;
  }, `the template ${name} to be approved`);
}

export function names(text: string | null | undefined, words: readonly string[]): boolean {
  const lower = (text ?? '').toLowerCase();
  return words.some((word) => lower.includes(word.toLowerCase()));
}

export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
