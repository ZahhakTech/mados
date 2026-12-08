// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, USER, V, channelAccount, smsTo, texted } from '../_support/messaging.ts';
import { P, bareNumber } from '../_support/phone.ts';
import { ADMIN, ada, bob, call, done, forbidden, mentions, refused, rest, userId, ident } from '../_support/steps.ts';

const SALES = 'Acme sales number';
const MAIN = 'Acme main number';
const TOOLS = [...ACCOUNT_TOOLS, ...READ_TOOLS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'phone.sending-number.ac1': TOOLS,
  'phone.sending-number.ac2': TOOLS,
  'phone.sending-number.ac3': TOOLS,
  'phone.sending-number.ac4': TOOLS,
  'phone.sending-number.ac5': [...TOOLS, 'wallet.topups.create', 'phone-numbers.buy'],
  'phone.sending-number.ac6': [...TOOLS, 'phone-numbers.release', 'phone-numbers.restore'],
};

export default {
  'phone.sending-number.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await channelAccount(h, expect, MAIN);
    const { conversation } = await texted(h, expect, a, 'hello sales', SALES);
    const mark = h.fakes.sms.sent.length;
    await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Hi Ada' }, 'Sam replies without picking a number');
    expect.equal(smsTo(h, mark, ident(h, '+12025550143'))[0]?.from, '+13125550100', 'the reply goes from Acme sales number');
  },
  'phone.sending-number.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await channelAccount(h, expect, SALES);
    await done(expect, rest(h, ADMIN), P.NumberAssign, { id: main.id, userIds: [userId(h, USER)] }, 'assigning Acme main number to Sam');
    try {
      const mark = h.fakes.sms.sent.length;
      await done(expect, rest(h, USER), V.Send, { contactId: b.id, channel: 'sms', body: 'Hi Bob' }, 'Sam texts Bob');
      expect.equal(smsTo(h, mark, ident(h, '+12025550199'))[0]?.from, '+12025550100', 'it goes from Acme main number');
    } finally {
      await done(expect, rest(h, ADMIN), P.NumberAssign, { id: main.id, userIds: [] }, 'unassigning it afterwards');
    }
  },
  'phone.sending-number.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await texted(h, expect, a, 'from sales', SALES);
    const mark = h.fakes.sms.sent.length;
    const sent = await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: main.id, body: 'From main' }, 'Sam picks Acme main number');
    expect.equal(smsTo(h, mark, ident(h, '+12025550143'))[0]?.from, '+12025550100', 'it goes from Acme main number');
    const reply = await texted(h, expect, a, 'got it', MAIN);
    expect.equal(reply.conversation.id, sent.conversationId, "Ada's reply joins the same conversation");
  },
  'phone.sending-number.ac4': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    forbidden(expect, await call(rest(h, USER), P.NumberAssign, { id: main.id, userIds: [userId(h, 'Kim')] }), 'a User assigns a number');
  },
  'phone.sending-number.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    fake(h, 'carrier').offer([{ number: '+12025550124', country: 'US', type: 'local', abilities: ['voice'] }]);
    const voiceOnly = await bareNumber(h, expect, ['voice'], '+12025550124');
    const mark = h.fakes.sms.sent.length;
    const message = refused(expect, await call(rest(h, USER), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: voiceOnly.id, body: 'Hi' }), 'invalid_input', 'texting from a voice-only number', 'channelAccountId');
    mentions(expect, message, ['SMS'], 'the error says that number cannot send SMS');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing is sent');
  },
  'phone.sending-number.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await done(expect, rest(h, ADMIN), P.NumberAssign, { id: main.id, default: true }, 'making Acme main number the default');
    const sales = await channelAccount(h, expect, SALES);
    const { conversation } = await texted(h, expect, a, 'last on sales', SALES);
    await done(expect, rest(h, ADMIN), P.NumberRelease, { id: sales.id }, 'releasing Acme sales number');
    try {
      const mark = h.fakes.sms.sent.length;
      const sent = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, body: 'Still here' }, 'Sam replies to Ada');
      expect.equal(smsTo(h, mark, ident(h, '+12025550143'))[0]?.from, '+12025550100', 'the reply goes from the default number');
      mentions(expect, sent.statusDetail ?? '', ['number'], 'the message box says why the number changed');
    } finally {
      await done(expect, rest(h, ADMIN), P.NumberRestore, { id: sales.id }, 'restoring Acme sales number');
    }
  },
} satisfies Bindings;
