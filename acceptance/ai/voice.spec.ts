// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { castAccount } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { A, ADMIN, USER, VOICE_TOOLS, adminOf, callAgent, draftAgent, entryFor, getAgent, onChannel, said, sayToAgent, voiceAgent } from '../_support/live-agents.ts';
import { V, conversationsOf, entriesOf } from '../_support/messaging.ts';
import * as PL from '../contracts/platform.ts';
import * as WA from '../contracts/wallet.ts';
import { ada, call, done, ident, mentions, poll, refused, rest } from '../_support/steps.ts';

function noticesFirst(words: readonly string[], notices: readonly string[]): boolean {
  const opening = words.slice(0, notices.length + 1).join(' ');
  return notices.every((n) => opening.includes(n));
}

export const uses: BindingFile['uses'] = {
  'ai.live-agent.voice.ac1': [...VOICE_TOOLS],
  'ai.live-agent.voice.ac2': [...VOICE_TOOLS],
  'ai.live-agent.voice.ac3': [...VOICE_TOOLS, 'live-ai-agents.voices.list'],
  'ai.live-agent.voice.ac4': [...VOICE_TOOLS, 'live-ai-agents.log.list'],
  'ai.live-agent.voice.ac5': [...VOICE_TOOLS, 'channel-accounts.connect'],
  'ai.live-agent.voice.ac6': [...VOICE_TOOLS, 'own-providers.connect', 'wallet.usage.list'],
  'ai.live-agent.voice.ac7': [...VOICE_TOOLS],
  'ai.live-agent.voice.ac8': [...VOICE_TOOLS],
};

const AI_NOTICE = 'You are speaking with our AI assistant.';

export default {
  'ai.live-agent.voice.ac1': async ({ h, expect }) => {
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk, how can I help?' }, { aiNotice: AI_NOTICE, recording: true, recordingNotice: 'This call is recorded.' });
    const notices = [agent.voice?.aiNotice ?? '', agent.voice?.recordingNotice ?? ''];
    expect.ok(notices.every((n) => n.length > 0), 'the agent has an AI notice and the recording notice it set');
    const a = await ada(h, expect);
    const { room } = await callAgent(h, expect, a);
    const words = await said(h, room.name, (w) => noticesFirst(w, notices), 'the notices first');
    expect.ok(noticesFirst(words, notices), "she first hears the agency's AI notice and that the call is recorded");
    const opening = words.join(' ');
    expect.ok(opening.includes('Front desk, how can I help?'), `then its greeting as written: ${opening}`);
    expect.equal(opening.split(agent.voice?.aiNotice ?? '-').length - 1, 1, 'the AI notice is said once');
    expect.equal(opening.split(agent.voice?.recordingNotice ?? '-').length - 1, 1, 'the recording notice is said once');
    expect.ok(opening.indexOf(agent.voice?.aiNotice ?? '-') < opening.indexOf(agent.voice?.recordingNotice ?? '-'), `the recording notice comes right after the AI notice: ${opening}`);
    const { reply } = await sayToAgent(h, room.name, 'Do you clean carpets?', [{ text: 'Yes, we clean carpets on weekdays.' }], 'Ada asks a question');
    expect.ok(reply.some((w) => w.includes('carpets')), 'then the agent answers her question');
    const latency = h.fakes.rooms.get(room.name).latenciesMs.at(-1) ?? Infinity;
    expect.ok(latency < 1200, `the agent starts answering within 1.2 seconds (${latency} ms)`);
  },

  'ai.live-agent.voice.ac2': async ({ h, expect }) => {
    const greeting = 'Front desk, how can I help?';
    const off = await voiceAgent(h, expect, { greeting }, { aiNotice: null });
    expect.equal(off.voice?.aiNotice ?? null, null, 'the notice is off');
    const a = await ada(h, expect);
    const first = await callAgent(h, expect, a);
    const quiet = await said(h, first.room.name, (w) => w.join(' ').includes(greeting), 'the greeting');
    expect.ok(!/\b(AI|artificial|automated)\b/i.test(quiet.join(' ')), `with it off, Ada hears no AI sentence: ${quiet.join(' ')}`);
    const own = 'Just so you know, our receptionist here is an automated helper.';
    await done(expect, adminOf(h), A.VoiceSet, { id: off.id, aiNotice: own }, 'turning it back on in their own words');
    await done(expect, adminOf(h), A.AgentPublish, { id: off.id }, 'publishing');
    const second = await callAgent(h, expect, a);
    const words = await said(h, second.room.name, (w) => w.join(' ').includes(greeting), 'the notice and the greeting');
    const heard = words.join(' ');
    expect.ok(heard.indexOf(own) >= 0 && heard.indexOf(own) < heard.indexOf(greeting), `back on, their words come first: ${heard}`);
    expect.equal(heard.split(own).length - 1, 1, 'and are said once');
  },

  'ai.live-agent.voice.ac8': async ({ h, expect }) => {
    const agent = await voiceAgent(h, expect, {}, { aiNotice: AI_NOTICE });
    const outcome = await call(rest(h, USER), A.VoiceSet, { id: agent.id, aiNotice: null });
    refused(expect, outcome, 'forbidden', 'Sam turning the AI notice off');
    expect.equal((await getAgent(h, expect, agent.id)).voice?.aiNotice, agent.voice?.aiNotice, 'the notice stays on');
  },

  'ai.live-agent.voice.ac3': async ({ h, expect }) => {
    const draft = await draftAgent(h, expect);
    await done(expect, adminOf(h), A.VoiceSet, { id: draft.id, on: true, languages: ['ar'] }, "answering in 'ar'");
    const { voices } = await done(expect, adminOf(h), A.VoicesList, {}, 'the voices');
    expect.equal(voices.length, 30, "Gemini Live's 30 voices are on offer");
    for (const voice of voices) {
      const set = await done(expect, adminOf(h), A.VoiceSet, { id: draft.id, voiceId: voice.id }, `choosing ${voice.name} to answer in 'ar'`);
      expect.equal([set.voice?.voiceId, set.voice?.languages], [voice.id, ['ar']], `${voice.name} answers in 'ar'`);
    }
    const before = (await getAgent(h, expect, draft.id)).voice;
    const outcome = await call(adminOf(h), A.VoiceSet, { id: draft.id, languages: ['ar', 'sw'] });
    const message = refused(expect, outcome, 'invalid_input', "answering in 'sw', a language Gemini Live does not speak", 'languages');
    mentions(expect, message, ['sw'], 'the error names the language no voice speaks');
    expect.equal((await getAgent(h, expect, draft.id)).voice, before, 'nothing changes');
  },

  'ai.live-agent.voice.ac4': async ({ h, expect }) => {
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk here.' }, { recording: true, transcripts: true });
    const a = await ada(h, expect);
    const { room, carrierId } = await callAgent(h, expect, a);
    await said(h, room.name, (w) => w.length > 0, 'the agent answering');
    await poll(async () => (h.fakes.rooms.get(room.name).recording ? true : null), 'the call recording');
    await sayToAgent(h, room.name, 'stop recording', [{ text: 'Recording has stopped.' }], 'Ada asks to stop recording');
    await poll(async () => (h.fakes.rooms.get(room.name).recording ? null : true), 'recording stopping');
    const secret = `My door code is ${Date.now() % 10_000}`;
    const { reply } = await sayToAgent(h, room.name, secret, [{ text: 'Thanks, noted.' }], 'Ada goes on talking');
    expect.ok(reply.length > 0, 'the call goes on');
    await fake(h, 'voice').hangup(carrierId);
    const entry = await entryFor(h, expect, agent.id, a.id, (e) => e.kind === 'call' && e.endedAt !== null, 'the call in the log');
    expect.ok(!entry.transcript.some((t) => t.text.includes(secret)), 'transcription stopped for the rest of the call');
    expect.equal(h.fakes.rooms.get(room.name).recording, false, 'recording stopped for the rest of the call');
  },

  'ai.live-agent.voice.ac5': async ({ h, expect }) => {
    const whatsapp = await castAccount(h, expect, 'Acme WhatsApp');
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk on WhatsApp.' }, { aiNotice: AI_NOTICE, recording: true });
    await onChannel(h, expect, agent.id, whatsapp.id);
    const notices = [agent.voice?.aiNotice ?? '', agent.voice?.recordingNotice ?? ''];
    const a = await ada(h, expect);
    const { room, callId } = await callAgent(h, expect, a, [], { channel: 'whatsapp', toNumber: whatsapp.address ?? '+12025550102' });
    await said(h, room.name, (w) => noticesFirst(w, notices), 'the agent answering with the notices');
    let shown = false;
    for (const c of await conversationsOf(h, expect, a.id, ADMIN)) {
      if ((await entriesOf(h, expect, c.id, ADMIN)).some((m) => m.call?.callId === callId && m.channel === 'whatsapp')) shown = true;
    }
    expect.ok(shown, "the call shows in Ada's conversation");
  },

  'ai.live-agent.voice.ac6': async ({ h, expect }) => {
    const own = ident(h, '+12025550190');
    const keys = fake(h, 'carrier').ownAccount('twilio', [own]);
    await done(expect, adminOf(h), PL.OwnProviderConnect, { kind: 'phone', provider: 'twilio', keys, accepted: { wordingVersion: 'own-phone-carrier-v1' } }, "connecting Acme's own carrier account");
    const account = await poll(async () => (await done(expect, adminOf(h), V.ChannelAccountList, {}, 'listing Channel accounts')).channelAccounts.find((c) => c.address === own) ?? null, 'the own number as a Channel account');
    const agent = await voiceAgent(h, expect, { greeting: 'Front desk, own line.' });
    await onChannel(h, expect, agent.id, account.id);
    const a = await ada(h, expect);
    const { room, carrierId } = await callAgent(h, expect, a, [], { toNumber: own });
    await said(h, room.name, (w) => w.length > 0, 'the agent answering');
    await sayToAgent(h, room.name, 'What are your prices?', [{ text: 'A regular clean is 80 USD.' }], 'Ada asks');
    await fake(h, 'voice').talk(carrierId, 60);
    await fake(h, 'voice').hangup(carrierId);
    const usage = await poll(async () => {
      const list = await done(expect, rest(h, 'Owner of Harbor', null), WA.UsageList, { limit: 200 }, "reading Harbor's usage");
      return list.usage.some((u) => u.providerRef === carrierId) || list.usage.some((u) => u.item.startsWith('ai')) ? list.usage : null;
    }, 'the call in the usage');
    const carrierMinutes = usage.filter((u) => u.providerRef === carrierId && !u.item.startsWith('ai'));
    expect.ok(carrierMinutes.every((u) => u.ownProvider || u.outcome === 'own_key'), "the carrier's minutes are on Acme's own account");
    expect.ok(usage.some((u) => u.item.startsWith('ai') && u.charge !== null && u.charge.amountMicros > 0), 'only AI usage is charged to the Wallet');
  },

  'ai.live-agent.voice.ac7': async ({ h, expect }) => {
    const prompt = 'Are you still there?';
    await voiceAgent(h, expect, { greeting: 'Front desk here.' }, { silence: { seconds: 8, prompt } });
    const a = await ada(h, expect);
    const { room, carrierId } = await callAgent(h, expect, a);
    await said(h, room.name, (w) => w.length > 0, 'the agent answering');
    await h.fakes.rooms.silence(room.name, 9);
    await said(h, room.name, (w) => w.includes(prompt), 'the agent asking whether she is still there');
    await h.fakes.rooms.silence(room.name, 9);
    await poll(async () => (h.fakes.rooms.get(room.name).closed ? true : null), 'the call ending');
    const words = h.fakes.rooms.said(room.name);
    expect.equal(words.filter((w) => w === prompt).length, 1, 'it asks once whether she is still there');
    expect.ok(words.lastIndexOf(prompt) < words.length - 1, 'then ends the call politely');
    expect.equal(fake(h, 'voice').calls.find((c) => c.id === carrierId)?.outcome, 'ended', 'the call ends');
  },
} satisfies Bindings;
