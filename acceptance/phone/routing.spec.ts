// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, KIM, USER, channelAccount, numberOf, without } from '../_support/messaging.ts';
import { CALL_TOOLS, P, UNDO, callEntry, carried, closedNow, rang, ringIn, withNumber, notes } from '../_support/phone.ts';
import { C, OWNER, ada, bob, call, done, entries, forbidden, ident, mentions, refused, rest, undoLast, userId, withRole } from '../_support/steps.ts';
import { VOICE_TOOLS, voiceAgent } from '../_support/live-agents.ts';
import * as A from '../contracts/ai.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

const MAIN = 'Acme main number';
const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, ...UNDO, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'phone.call.route.ac1': TOOLS,
  'phone.call.route.ac2': TOOLS,
  'phone.call.route.ac3': TOOLS,
  'phone.call.route.ac4': TOOLS,
  'phone.call.route.ac5': TOOLS,
  'phone.call.route.ac6': [...TOOLS, ...VOICE_TOOLS],
  'phone.call.route.ac7': TOOLS,
  'phone.call.route.ac8': [...TOOLS, 'notifications.list'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'phone.call.route.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'users', userIds: [userId(h, USER), userId(h, KIM)], mode: 'all-at-once' } } }, async () => {
      const { carrierId, callId } = await ringIn(h, expect, a, MAIN, {}, KIM);
      expect.equal(new Set(rang(h, carrierId)), new Set([userId(h, USER), userId(h, KIM)]), 'Sam and Kim ring at once');
      const answered = await done(expect, rest(h, KIM), P.CallAnswer, { id: callId }, 'Kim answers');
      expect.equal(answered.answeredBy, userId(h, KIM), 'Kim is connected');
      const sam = carried(h, carrierId).legs.find((l) => l.to === `user:${userId(h, USER)}`);
      expect.ok(sam && sam.state !== 'ringing', "Sam's softphone stops ringing");
      const entry = await callEntry(h, expect, a.id, (m) => m.call?.callId === callId && m.call.answeredBy === userId(h, KIM), "the answered call in Ada's conversation", KIM);
      expect.equal(entry.call?.direction, 'inbound', 'an inbound call answered by Kim');
    });
  },
  'phone.call.route.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'users', userIds: [userId(h, USER), userId(h, KIM)], mode: 'round-robin' } } }, async () => {
      const order: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { carrierId } = await ringIn(h, expect, a, MAIN);
        order.push(...rang(h, carrierId));
        await fake(h, 'voice').hangup(carrierId);
      }
      expect.equal(order, [userId(h, USER), userId(h, KIM), userId(h, USER)], 'they ring Sam, then Kim, then Sam');
    });
  },
  'phone.call.route.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    const routing = { ring: { kind: 'users' as const, userIds: [userId(h, USER), userId(h, KIM)], mode: 'all-at-once' as const }, hours: closedNow(), outsideHours: { kind: 'voicemail' as const } };
    await withNumber(h, expect, main.id, { routing }, async () => {
      const { carrierId } = await ringIn(h, expect, a, MAIN);
      expect.equal(rang(h, carrierId), [], 'no softphone rings outside working hours');
      expect.ok(carried(h, carrierId).heard.includes('voicemail-greeting'), 'she reaches voicemail');
    });
  },
  'phone.call.route.ac4': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const sales = await channelAccount(h, expect, 'Acme sales number');
    await withNumber(h, expect, sales.id, { forwarding: { to: numberOf(MAIN), when: 'always' } }, async () => {
      const message = refused(expect, await call(rest(h, 'Acme Admin'), P.NumberUpdate, { id: main.id, forwarding: { to: numberOf('Acme sales number'), when: 'always' } }), 'invalid_input', 'forwarding that would loop', 'forwarding.to');
      mentions(expect, message, ['loop'], 'the error says the forwarding would loop');
    });
  },
  'phone.call.route.ac6': async ({ h, expect }) => {
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk, how can I help?' });
    try {
      const a = await ada(h, expect);
      await withEmptyWallet(h, async () => {
        const { carrierId } = await ringIn(h, expect, a);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        expect.equal(h.fakes.rooms.byCall(carrierId) ?? null, null, 'no AI answers: the call reaches no voice room');
        expect.ok(carried(h, carrierId).heard.includes('voicemail-greeting'), `the call goes to voicemail (heard ${JSON.stringify(carried(h, carrierId).heard)})`);
      });
    } finally {
      await done(expect, rest(h, 'Acme Admin'), A.ChannelsSet, { id: agent.id, channelAccountIds: [] }, 'taking the agent off Acme main number');
    }
  },
  'phone.call.route.ac5': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const lines = (await entries(h, main.id)).length;
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.NumberUpdate, { id: main.id, routing: { ring: { kind: 'user', userId: userId(h, USER) } } }), 'changing routing without manage settings');
    });
    expect.equal((await entries(h, main.id)).length, lines, 'the routing is unchanged');
  },
  'phone.call.route.ac7': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'user', userId: userId(h, USER) } } }, async () => {
      await done(expect, rest(h, 'Acme Admin'), P.NumberUpdate, { id: main.id, routing: { ring: { kind: 'user', userId: userId(h, KIM) } } }, 'changing the routing to ring Kim');
      await undoLast(h, expect, rest(h, 'Acme Admin'), main.id, 'undoing the change');
      const { carrierId } = await ringIn(h, expect, a, MAIN);
      expect.equal(rang(h, carrierId), [userId(h, USER)], 'the previous routing is back, and the next call rings Sam');
      await fake(h, 'voice').hangup(carrierId);
    });
  },
  'phone.call.route.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const jordan = ident(h, '+12025550164');
    const other = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Jordan', phone: jordan }, 'adding a second caller');
    const main = await channelAccount(h, expect, MAIN);
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'users', userIds: [userId(h, USER), userId(h, KIM)], mode: 'all-at-once' }, unanswered: { kind: 'voicemail' } } }, async () => {
      const first = await ringIn(h, expect, b, MAIN);
      await done(expect, rest(h, USER), P.CallAnswer, { id: first.callId }, 'Sam takes another call');
      const second = await ringIn(h, expect, { id: other.id, phone: jordan }, MAIN);
      await done(expect, rest(h, KIM), P.CallAnswer, { id: second.callId }, 'Kim takes another call');
      const before = { sam: await notes(h, expect, USER, [a.id]), kim: await notes(h, expect, KIM, [a.id]) };
      const { carrierId, callId } = await ringIn(h, expect, a, MAIN);
      await fake(h, 'voice').noAnswer(carrierId);
      expect.ok(carried(h, carrierId).heard.includes('voicemail-greeting'), 'the call goes to voicemail after the ring time');
      const ids = [a.id, callId];
      expect.ok((await notes(h, expect, USER, ids)) > before.sam && (await notes(h, expect, KIM, ids)) > before.kim, 'Sam and Kim each get a missed-call Notification');
      await fake(h, 'voice').hangup(first.carrierId);
      await fake(h, 'voice').hangup(second.carrierId);
    });
  },
} satisfies Bindings;
