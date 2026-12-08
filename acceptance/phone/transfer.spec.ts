// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, KIM, LEE, USER, channelAccount } from '../_support/messaging.ts';
import { CALL_TOOLS, P, READ_MONEY, callOut, carried, charged, wallet } from '../_support/phone.ts';
import { ada, call, done, mentions, refused, rest, userId, ident } from '../_support/steps.ts';

async function onCall(h: Harness, expect: Expect) {
  const a = await ada(h, expect);
  const main = await channelAccount(h, expect, 'Acme main number');
  const { call: placed, carrierId } = await callOut(h, expect, { contactId: a.id, channelAccountId: main.id }, 'Sam calls Ada');
  if (!carrierId) throw new Error(`the call was blocked: ${placed.statusDetail ?? ''}`);
  await fake(h, 'voice').answer(carrierId);
  return { a, id: placed.id, carrierId };
}

function leg(h: Harness, carrierId: string, to: string) {
  return carried(h, carrierId).legs.find((l) => l.to === to);
}

const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, 'contacts.create', 'calls.start', 'calls.answer'];

export const uses: BindingFile['uses'] = {
  'phone.call.transfer.ac1': TOOLS,
  'phone.call.transfer.ac2': [...TOOLS, ...READ_MONEY],
  'phone.call.transfer.ac3': TOOLS,
  'phone.call.transfer.ac4': TOOLS,
  'phone.call.transfer.ac5': TOOLS,
};

export default {
  'phone.call.transfer.ac1': async ({ h, expect }) => {
    const { id, carrierId } = await onCall(h, expect);
    await done(expect, rest(h, USER), P.CallTransfer, { id, to: { userId: userId(h, KIM) }, warm: true }, 'Sam transfers Ada to Kim after speaking to her first');
    const answered = await done(expect, rest(h, KIM), P.CallAnswer, { id }, 'Kim takes the transfer');
    expect.equal(leg(h, carrierId, `user:${userId(h, KIM)}`)?.state, 'connected', 'Ada is connected to Kim');
    expect.ok(leg(h, carrierId, `user:${userId(h, USER)}`)?.state === 'ended', 'Sam leaves');
    expect.ok(answered.legs.some((l) => l.kind === 'transfer' && l.userId === userId(h, KIM)), 'the call shows the transfer from Sam to Kim');
    await fake(h, 'voice').hangup(carrierId);
  },
  'phone.call.transfer.ac2': async ({ h, expect }) => {
    const { id, carrierId } = await onCall(h, expect);
    const before = await wallet(h, expect);
    const joined = await done(expect, rest(h, USER), P.CallAddParticipant, { id, number: ident(h, '+12025550199') }, "Sam adds Bob's number");
    await fake(h, 'voice').answer(carrierId);
    expect.ok(joined.legs.some((l) => l.kind === 'participant' && l.to === ident(h, '+12025550199')), 'Bob joins as a third person');
    expect.equal(leg(h, carrierId, ident(h, '+12025550199'))?.state, 'connected', 'all three hear each other');
    await fake(h, 'voice').talk(carrierId, 60);
    await fake(h, 'voice').hangup(carrierId);
    await charged(h, expect, before, 'the Wallet charged for the added leg');
  },
  'phone.call.transfer.ac3': async ({ h, expect }) => {
    const { id, carrierId } = await onCall(h, expect);
    await done(expect, rest(h, USER), P.CallTransfer, { id, to: { userId: userId(h, KIM) } }, 'Sam transfers Ada to Kim');
    await fake(h, 'voice').noAnswer(carrierId);
    expect.equal(leg(h, carrierId, `user:${userId(h, USER)}`)?.state, 'connected', 'Ada is back with Sam');
    await fake(h, 'voice').hangup(carrierId);
  },
  'phone.call.transfer.ac4': async ({ h, expect }) => {
    const { id, carrierId } = await onCall(h, expect);
    const message = refused(expect, await call(rest(h, USER), P.CallTransfer, { id, to: { userId: userId(h, LEE) } }), 'invalid_input', 'transferring to Lee', 'to');
    mentions(expect, message, ['Lee'], "the error says Lee cannot take Acme's calls");
    expect.equal(leg(h, carrierId, `user:${userId(h, USER)}`)?.state, 'connected', 'Ada stays with Sam');
    await fake(h, 'voice').hangup(carrierId);
  },
  'phone.call.transfer.ac5': async ({ h, expect }) => {
    const { id, carrierId } = await onCall(h, expect);
    const message = refused(expect, await call(rest(h, USER), P.CallTransfer, { id, to: { number: '+252612345678' } }), 'invalid_input', 'transferring to a high-risk destination', 'to');
    mentions(expect, message, ['destination'], 'the error says the destination is off');
    expect.equal(leg(h, carrierId, `user:${userId(h, USER)}`)?.state, 'connected', 'Ada stays with Sam');
    await fake(h, 'voice').hangup(carrierId);
  },
} satisfies Bindings;
