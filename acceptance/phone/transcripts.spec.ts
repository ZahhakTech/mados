// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, KIM, USER, V, channelAccount } from '../_support/messaging.ts';
import { CALL_TOOLS, P, READ_MONEY, UNDO, callEntry, callOut, charged, wallet, withNumber } from '../_support/phone.ts';
import { R, ada, bob, call, done, poll, refused, rest, userId, withRole } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';

const TRANSCRIBE = { recording: { record: true, transcribe: true } };

async function transcribed(h: Harness, expect: Expect, contactId: string, words: string[], stopAfter?: number) {
  const main = await channelAccount(h, expect, 'Acme main number');
  return withNumber(h, expect, main.id, TRANSCRIBE, async () => {
    const { call: placed, carrierId } = await callOut(h, expect, { contactId, channelAccountId: main.id }, 'Sam calls');
    if (!carrierId) throw new Error('the call was blocked');
    await fake(h, 'voice').answer(carrierId);
    await fake(h, 'voice').say(carrierId, 'user', 'Hello, this is Sam from Acme.');
    for (const w of words) await fake(h, 'voice').say(carrierId, 'contact', w);
    await fake(h, 'voice').talk(carrierId, stopAfter ?? 180);
    if (stopAfter !== undefined) {
      await done(expect, rest(h, USER), P.RecordingStop, { id: placed.id }, 'stopping recording halfway');
      await fake(h, 'voice').say(carrierId, 'contact', 'This part is private.');
      await fake(h, 'voice').talk(carrierId, stopAfter);
    }
    await fake(h, 'voice').hangup(carrierId);
    return placed.id;
  });
}

async function ready(h: Harness, expect: Expect, callId: string) {
  return poll(async () => {
    const t = await done(expect, rest(h, USER), P.TranscriptGet, { callId }, 'reading the transcript');
    return t.status === 'ready' ? t : null;
  }, 'the transcript', 120_000);
}

const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, ...UNDO, 'contacts.create', 'phone-numbers.update', 'calls.start', 'calls.recording.stop'];

export const uses: BindingFile['uses'] = {
  'phone.call.transcript.ac1': [...TOOLS, ...READ_MONEY, 'records.timeline.list'],
  'phone.call.transcript.ac2': TOOLS,
  'phone.call.transcript.ac4': TOOLS,
  'phone.call.transcript.ac5': [...TOOLS, 'conversations.search'],
  'phone.call.transcript.ac3': TOOLS,
};

export default {
  'phone.call.transcript.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const before = await wallet(h, expect);
    const callId = await transcribed(h, expect, a.id, ['Hi Sam, I wanted to book a visit.']);
    const t = await ready(h, expect, callId);
    const speakers = new Set(t.segments.map((s) => s.speaker));
    expect.ok(speakers.has('user') && speakers.has('contact'), 'the transcript has both speakers');
    expect.ok((t.summary ?? '').length > 0, 'and a summary');
    const entry = await callEntry(h, expect, a.id, (m) => m.call?.callId === callId && (m.call.transcript ?? '').length > 0, "the transcript in Ada's conversation");
    await poll(async () => {
      const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: a.id }, "reading Ada's timeline");
      return timeline.entries.some((e) => e.type === 'call' && e.refId === entry.id && e.summary.length > 0) ? true : null;
    }, "Ada's timeline to show it", 30_000);
    await charged(h, expect, before, 'the Wallet charged for it');
  },
  'phone.call.transcript.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const callId = await transcribed(h, expect, a.id, ['First half words.'], 90);
    const t = await ready(h, expect, callId);
    expect.ok(t.coversUntilSecond !== null && t.coversUntilSecond <= 90, 'it covers only the first half');
    expect.ok(t.segments.every((s) => s.atSecond <= 90 && !s.text.includes('private')), 'nothing after the stop is in it');
  },
  'phone.call.transcript.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    await withNumber(h, expect, main.id, TRANSCRIBE, async () => {
      const { call: placed, carrierId } = await callOut(h, expect, { contactId: a.id, channelAccountId: main.id }, 'Sam calls Ada on a recorded, transcribed number');
      if (!carrierId) throw new Error(`the call was blocked: ${placed.statusDetail ?? ''}`);
      await fake(h, 'voice').answer(carrierId);
      await fake(h, 'voice').say(carrierId, 'contact', 'Hi Sam, I wanted to book a visit.');
      await fake(h, 'voice').talk(carrierId, 120);
      await withEmptyWallet(h, async () => {
        await fake(h, 'voice').hangup(carrierId);
        const entry = await callEntry(h, expect, a.id, (m) => m.call?.callId === placed.id && m.call.durationSeconds !== null, "the ended call in Ada's conversation");
        const t = await poll(async () => {
          const got = await done(expect, rest(h, USER), P.TranscriptGet, { callId: placed.id }, 'reading the transcript');
          return got.status === 'pending' ? null : got;
        }, 'the transcript to settle', 30_000);
        expect.equal({ status: t.status, segments: t.segments.length }, { status: 'skipped', segments: 0 }, 'no transcript is made');
        expect.equal(entry.call?.recordingState, 'kept', 'the recording is kept');
        const noted = await callEntry(h, expect, a.id, (m) => m.call?.callId === placed.id && (m.call.transcriptNote ?? '') !== '', 'the call entry saying why there is no transcript');
        expect.ok(/wallet/i.test(noted.call?.transcriptNote ?? ''), `the call entry says the Wallet could not cover it: ${noted.call?.transcriptNote ?? ''}`);
      });
    });
  },
  'phone.call.transcript.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect, { ownerId: userId(h, USER) });
    const callId = await transcribed(h, expect, b.id, ['Bob speaking.']);
    await ready(h, expect, callId);
    await withRole(h, KIM, 'assigned', async () => {
      refused(expect, await call(rest(h, KIM), P.TranscriptGet, { callId }), 'not_found', "Kim opens Bob's transcript by id");
    });
  },
  'phone.call.transcript.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const callId = await transcribed(h, expect, a.id, ['The code is 4471.']);
    await ready(h, expect, callId);
    const hits = await poll(async () => {
      const found = await done(expect, rest(h, USER), V.Search, { q: '4471' }, 'searching Conversations for 4471');
      return found.hits.length ? found.hits : null;
    }, 'the call to be searchable');
    const entry = await callEntry(h, expect, a.id, (m) => m.call?.callId === callId, 'the call entry');
    expect.ok(hits.some((x) => x.messageId === entry.id), 'the call is a hit');
  },
} satisfies Bindings;
