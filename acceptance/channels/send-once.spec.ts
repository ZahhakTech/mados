// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ago, unique, type NetworkKey } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, send, type Message } from '../_support/messaging.ts';
import { call, done, forbidden, rest, shaped } from '../_support/steps.ts';
import { FB, NETWORKS, REPLY_TOOLS, TG, WA, messageNow, networkIn, recover, sentTo, type WroteIn } from './helpers.ts';

async function crashed(h: Harness, expect: Expect, key: NetworkKey, account: string): Promise<{ wrote: WroteIn; message: Message; before: number; body: string }> {
  const wrote = await networkIn(h, expect, key, account);
  const before = fake(h, key).sent.length;
  const body = unique(`Answer on ${key}`);
  fake(h, key).behaveNext('crash-after-accept');
  const message = await send(h, expect, { conversationId: wrote.conversation.id, body }, `replying on ${key}`);
  return { wrote, message, before, body };
}

async function once(h: Harness, expect: Expect, key: NetworkKey, run: { wrote: WroteIn; message: Message; before: number; body: string }): Promise<void> {
  await recover(h);
  expect.equal(sentTo(h, key, run.before, run.wrote.from).filter((s) => s.body === run.body).length, 1, `the fake ${key} provider holds exactly one reply`);
  const now = await messageNow(h, expect, run.message.id);
  expect.ok(['sent', 'delivered', 'read'].includes(now.status), `it shows as sent, not failed (status ${now.status}: ${now.statusDetail ?? ''})`);
}

const crashStep = (key: NetworkKey, account: string): Bindings[string] => async ({ h, expect }) => once(h, expect, key, await crashed(h, expect, key, account));

export const uses: BindingFile['uses'] = {
  'channels.send-once.ac1': [...REPLY_TOOLS],
  'channels.send-once.ac2': [...REPLY_TOOLS],
  'channels.send-once.ac3': [...REPLY_TOOLS],
  'channels.send-once.ac4': [...REPLY_TOOLS],
  'channels.send-once.ac5': [...REPLY_TOOLS],
  'channels.send-once.ac6': [...REPLY_TOOLS],
  'channels.send-once.ac7': [...REPLY_TOOLS],
  'channels.send-once.ac8': [...REPLY_TOOLS],
  'channels.send-once.ac9': [...REPLY_TOOLS],
  'channels.send-once.ac10': [...REPLY_TOOLS],
};

export default {
  'channels.send-once.ac1': async ({ h, expect }) => {
    for (const n of NETWORKS) {
      const wrote = await networkIn(h, expect, n.key, n.account);
      const before = fake(h, n.key).sent.length;
      const body = unique(`One answer on ${n.key}`);
      const message = await send(h, expect, { conversationId: wrote.conversation.id, body }, `replying on ${n.key}`);
      expect.equal(sentTo(h, n.key, before, wrote.from).filter((s) => s.body === body).length, 1, `the fake ${n.key} provider receives exactly one reply`);
      const now = await messageNow(h, expect, message.id);
      expect.ok(['sent', 'delivered', 'read'].includes(now.status), `the ${n.key} reply shows as sent (status ${now.status})`);
    }
  },
  'channels.send-once.ac2': crashStep('whatsapp', WA),
  'channels.send-once.ac3': crashStep('facebook', FB),
  'channels.send-once.ac4': crashStep('instagram', 'Acme Instagram'),
  'channels.send-once.ac5': crashStep('telegram', TG),
  'channels.send-once.ac6': crashStep('tiktok', 'Acme TikTok'),

  'channels.send-once.ac7': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'telegram', TG);
    const before = fake(h, 'telegram').sent.length;
    const body = unique('Answer after a dropped connection');
    fake(h, 'telegram').behaveNext('drop-before-accept');
    const message = await send(h, expect, { conversationId: wrote.conversation.id, body }, 'replying on Telegram');
    expect.equal(sentTo(h, 'telegram', before, wrote.from).length, 0, 'the provider did not take the first try');
    await recover(h);
    expect.equal(sentTo(h, 'telegram', before, wrote.from).filter((s) => s.body === body).length, 1, 'after recovery the reply goes once, and the person has exactly one');
    const now = await messageNow(h, expect, message.id);
    expect.ok(['sent', 'delivered', 'read'].includes(now.status), `it shows as sent (status ${now.status})`);
  },

  'channels.send-once.ac8': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) });
    const d = rest(h, USER);
    const input = { conversationId: wrote.conversation.id, body: unique('Your order shipped') };
    const operationId = randomUUID();
    const before = fake(h, 'whatsapp').sent.length;
    fake(h, 'whatsapp').behaveNext('timeout-after-accept');
    const first = await call(d, V.Send, input, { operationId, loseFirstReply: true });
    const saved = shaped(expect, V.Send, await call(d, V.Send, input, { operationId }), 'the retry under the same operation id');
    const again = shaped(expect, V.Send, await call(d, V.Send, input, { operationId }), 'a second retry under the same operation id');
    expect.equal(again.id, saved.id, 'the retry returns the same message');
    if (first.ok) expect.equal((first.data as { id: string }).id, saved.id, "the client's own retry got the same message");
    await recover(h);
    expect.equal(sentTo(h, 'whatsapp', before, wrote.from).filter((s) => s.body === input.body).length, 1, 'the provider holds exactly one reply');
  },

  'channels.send-once.ac9': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'facebook', FB);
    fake(h, 'facebook').failNext({ code: '551', message: 'This person is not available right now.' });
    const message = await send(h, expect, { conversationId: wrote.conversation.id, body: unique('Are you still there?') }, 'replying on Messenger');
    const now = await messageNow(h, expect, message.id);
    expect.equal(now.status, 'failed', 'the reply shows as failed');
    expect.ok(/not available/i.test(now.statusDetail ?? ''), `it shows the provider's reason, got ${now.statusDetail ?? ''}`);
    await recover(h);
    expect.equal(fake(h, 'facebook').refused.filter((r) => r.to === wrote.from).length, 1, 'it is never tried again');
    expect.equal(sentTo(h, 'facebook', 0, wrote.from).length, 0, 'nothing reached the person');
  },

  'channels.send-once.ac10': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) });
    const assistant = h.assistant(USER, { subAccount: 'Acme', tools: ['conversations.list', 'conversations.get', 'conversations.messages.list'] });
    const before = fake(h, 'whatsapp').sent.length;
    forbidden(expect, await call(assistant.driver('mcp'), V.Send, { conversationId: wrote.conversation.id, body: unique('Hello from the assistant') }), 'the assistant replies without send in its Grant');
    await recover(h);
    expect.equal(sentTo(h, 'whatsapp', before, wrote.from).length, 0, 'nothing reaches the provider after the worker recovers');
    const messages = await done(expect, rest(h, USER), V.MessageList, { conversationId: wrote.conversation.id, limit: 200 }, 'reading the conversation');
    expect.ok(!messages.messages.some((m) => m.direction === 'outbound'), 'nothing is queued');
  },

} satisfies Bindings;
