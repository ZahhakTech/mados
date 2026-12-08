// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, asWritten, channelAccount, freshPhone } from '../_support/messaging.ts';
import { A, VOICE_TOOLS, adminOf, callAgent, said, sayToAgent, voiceAgent } from '../_support/live-agents.ts';
import { P, UNDO, ringIn, withNumber } from '../_support/phone.ts';
import { USER, W, ada, bob, call, done, enrolled, key, notEnrolled, rest, settle, sms, trigger, userId } from '../_support/workflows.ts';
import { handed, listening, refusedTrigger, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];
const RING = [...ACCOUNT_TOOLS, 'contacts.create', 'conversations.list', 'conversations.messages.list'];
const MAIN = 'Acme main number';

export const uses: BindingFile['uses'] = {
  'workflows.trigger.call.ac1': [...LISTEN, ...RING, 'conversations.send'],
  'workflows.trigger.call.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.call.ac3': ['workflows.create', 'workflows.get'],
  'workflows.trigger.call.ac4': [...LISTEN, ...RING],
  'workflows.trigger.call.ac5': [...LISTEN, ...RING, ...UNDO, 'phone-numbers.update', 'calls.answer', 'calls.transcript.get'],
  'workflows.trigger.call.ac6': [...LISTEN, ...RING, ...VOICE_TOOLS, ...UNDO, 'phone-numbers.update', 'calls.answer'],
};

export default {
  'workflows.trigger.call.ac1': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const text = `Sorry we missed you ${key('c')}`;
    const wf = await listening(h, expect, 'Missed call text-back', trigger(T.callEnded, { direction: 'inbound', outcome: 'missed', channelAccountId: main.id }), [sms(text, main.id)]);
    const phone = freshPhone();
    const a = await ada(h, expect, { phone });
    const mark = h.fakes.sms.sent.length;
    const { carrierId } = await ringIn(h, expect, a, MAIN);
    await fake(h, 'voice').noAnswer(carrierId);
    await fake(h, 'voice').hangup(carrierId);
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her missed call');
    await settle(h, expect, e.id, (x) => x.status !== 'active', 'her Enrollment to finish');
    const toAda = h.fakes.sms.sent.slice(mark).filter((m) => m.to === phone);
    expect.equal(toAda.map((m) => asWritten(m.body, { first: true })), [text], 'Ada gets the SMS');
  },

  'workflows.trigger.call.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Missed call text-back', trigger(T.callEnded, { direction: 'inbound', outcome: 'missed' }));
  },

  'workflows.trigger.call.ac3': async ({ h, expect }) => {
    await refusedTrigger(h, expect, 'Long calls', trigger(T.callEnded, { minSeconds: -5 }), 'definition.triggers.0.options');
  },

  'workflows.trigger.call.ac4': async ({ h, expect }) => {
    await channelAccount(h, expect, MAIN);
    const wf = await listening(h, expect, 'Answered calls', trigger(T.callEnded, { outcome: 'answered' }));
    const b = await bob(h, expect, { phone: freshPhone() });
    const { carrierId } = await ringIn(h, expect, b, MAIN);
    await fake(h, 'voice').noAnswer(carrierId);
    await fake(h, 'voice').leaveVoicemail(carrierId, 8, 'please call me back');
    await fake(h, 'voice').hangup(carrierId);
    await notEnrolled(h, expect, wf.id, b.id, 'a call that reached voicemail never counts as answered');
  },

  'workflows.trigger.call.ac5': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const wf = await listening(h, expect, 'Call summary', trigger(T.transcriptReady));
    const a = await ada(h, expect, { phone: freshPhone() });
    const change = { routing: { ring: { kind: 'user' as const, userId: userId(h, USER) } }, recording: { record: true, transcribe: true } };
    await withNumber(h, expect, main.id, change, async () => {
      const { carrierId, callId } = await ringIn(h, expect, a, MAIN);
      await done(expect, rest(h, USER), P.CallAnswer, { id: callId }, 'Sam answers');
      await fake(h, 'voice').say(carrierId, 'contact', 'I would like a quote for the spring offer');
      await fake(h, 'voice').talk(carrierId, 30);
      await fake(h, 'voice').hangup(carrierId);
      const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled once her transcript is ready', USER, 60_000);
      await handed(h, expect, e.id, ['quote'], 'the transcript');
    });
  },

  'workflows.trigger.call.ac6': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk, how can I help?' });
    const wf = await listening(h, expect, 'After AI calls', trigger(T.callEnded, { callType: 'ai', agentId: agent.id }));
    const a = await ada(h, expect, { phone: freshPhone() });
    try {
      const { carrierId, room } = await callAgent(h, expect, a);
      await said(h, room.name, (w) => w.length > 0, "the agent's opening");
      await sayToAgent(h, room.name, 'Do you clean carpets?', [{ text: 'Yes, we clean carpets on weekdays.' }], 'Ada asks a question');
      await fake(h, 'voice').talk(carrierId, 20);
      await fake(h, 'voice').hangup(carrierId);
    } finally {
      await call(adminOf(h), A.ChannelsSet, { id: agent.id, channelAccountIds: [] });
    }
    const b = await bob(h, expect, { phone: freshPhone() });
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'user' as const, userId: userId(h, USER) } } }, async () => {
      const { carrierId, callId } = await ringIn(h, expect, b, MAIN);
      await done(expect, rest(h, USER), P.CallAnswer, { id: callId }, 'Sam answers');
      await fake(h, 'voice').talk(carrierId, 20);
      await fake(h, 'voice').hangup(carrierId);
    });
    await enrolled(h, expect, wf.id, a.id, "Ada enrolled by her call 'Front desk' took", USER, 60_000);
    await notEnrolled(h, expect, wf.id, b.id, 'a call a person took never counts as one the agent took');
  },
} satisfies Bindings;
