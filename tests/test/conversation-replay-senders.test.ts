// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { ok, OWNER, rest } from './attack-account.ts';
import type { ConversationOut, MessageOut } from './attack-conversations.ts';

it('two staff replay scenarios in one business have distinct threads on its sender, and a second business uses its own number', async () => {
  const h = await boot({ wallet: { limits: { topUpDaily: 1_000_000_000_000n } } });
  try {
    ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 250_000_000, currency: 'USD' } }), 'fund the agency test wallet');
    const maker = h.makers['*:conversation'];
    if (!maker) throw new Error('The Inbox conversation maker is missing');
    const make = maker;
    async function thread(place: 'Acme' | 'Birch', tool: 'conversations.update' | 'conversations.assign') {
      const staff = rest(h, OWNER, place);
      const id = await make({
        tool, field: 'id', subAccountId: h.world.subAccount(place).id, made: {}, fakes: h.fakes,
        call: async (name, input) => ok<Record<string, unknown>>(await staff.call(name, input), name),
      });
      const conversation = ok<ConversationOut>(await staff.call('conversations.get', { id, markRead: false }), 'open the staff thread');
      const { messages } = ok<{ messages: MessageOut[] }>(await staff.call('conversations.messages.list', { conversationId: id }), 'read its text');
      expect(messages).toHaveLength(1);
      expect(messages[0]).toMatchObject({ channel: 'sms', direction: 'outbound', conversationId: id, contactId: conversation.contactId });
      expect(messages[0]?.channelAccountId).toEqual(expect.any(String));
      return { id, contact: conversation.contactId, sender: messages[0]?.channelAccountId };
    }
    const first = await thread('Acme', 'conversations.assign');
    const second = await thread('Acme', 'conversations.update');
    expect(first.sender).toBe(second.sender);
    const third = await thread('Birch', 'conversations.assign');
    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(new Set([first.contact, second.contact, third.contact]).size).toBe(3);
    expect(third.sender).not.toBe(first.sender);
  } finally {
    await h.close();
  }
}, 120_000);
