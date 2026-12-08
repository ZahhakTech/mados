// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, KIM, USER, channelAccount, without } from '../_support/messaging.ts';
import { CALL_TOOLS, P, UNDO, callEntry, callOut, carried, talk, withNumber } from '../_support/phone.ts';
import { ada, bob, call, done, entries, forbidden, mentions, refused, rest, userId, withRole } from '../_support/steps.ts';
import * as PL from '../contracts/platform.ts';

const MAIN = 'Acme main number';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RECORD = { recording: { record: true, transcribe: false } };

async function recorded<T>(h: Harness, expect: Expect, fn: (mainId: string) => Promise<T>): Promise<T> {
  const main = await channelAccount(h, expect, MAIN);
  return withNumber(h, expect, main.id, RECORD, () => fn(main.id));
}

const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, ...UNDO, 'contacts.create', 'calls.start'];

export const uses: BindingFile['uses'] = {
  'phone.call.recording.ac1': TOOLS,
  'phone.call.recording.ac2': [...TOOLS, 'calls.add-participant', 'calls.answer'],
  'phone.call.recording.ac3': TOOLS,
  'phone.call.recording.ac4': TOOLS,
  'phone.call.recording.ac5': TOOLS,
  'phone.call.recording.ac6': ACCOUNT_TOOLS,
  'phone.call.recording.ac7': [...TOOLS, 'retention.get', 'retention.set'],
};


export default {
  'phone.call.recording.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await recorded(h, expect, async (mainId) => {
      const { call: placed, carrierId } = await talk(h, expect, { contactId: a.id, channelAccountId: mainId }, 120, 'Sam calls Ada for 2 minutes');
      expect.equal(carried(h, carrierId).heard[0], 'notice', 'Ada heard the notice before anything was kept');
      const audio = await done(expect, rest(h, USER), P.RecordingGet, { callId: placed.id }, 'reading the recording');
      expect.equal(audio.startsWithNotice, true, 'the recording starts with the notice');
      await callEntry(h, expect, a.id, (m) => m.call?.callId === placed.id && m.call.recording, "the recording in Ada's conversation");
    });
  },
  'phone.call.recording.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await recorded(h, expect, async (mainId) => {
      const { call: placed, carrierId } = await callOut(h, expect, { contactId: a.id, channelAccountId: mainId }, 'Sam calls Ada');
      if (!carrierId) throw new Error('the call was blocked');
      await fake(h, 'voice').answer(carrierId);
      try {
        const before = carried(h, carrierId).heard.filter((x) => x === 'notice').length;
        await done(expect, rest(h, USER), P.CallAddParticipant, { id: placed.id, userId: userId(h, KIM) }, 'Sam adds Kim');
        await done(expect, rest(h, KIM), P.CallAnswer, { id: placed.id }, 'Kim joins');
        expect.ok(carried(h, carrierId).heard.filter((x) => x === 'notice').length > before, 'the notice plays again when Kim joins');
      } finally {
        await fake(h, 'voice').hangup(carrierId);
      }
    });
  },
  'phone.call.recording.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await recorded(h, expect, async (mainId) => {
      const { call: placed, carrierId } = await callOut(h, expect, { contactId: a.id, channelAccountId: mainId }, 'Sam calls Ada');
      if (!carrierId) throw new Error('the call was blocked');
      await fake(h, 'voice').answer(carrierId);
      await fake(h, 'voice').talk(carrierId, 60);
      await fake(h, 'voice').say(carrierId, 'contact', 'Please stop recording.');
      const stopped = await done(expect, rest(h, USER), P.RecordingStop, { id: placed.id }, 'Sam taps stop');
      expect.equal({ recording: stopped.recording.state, transcription: stopped.transcription.state === 'pending' || stopped.transcription.state === 'ready' }, { recording: 'stopped', transcription: false }, 'recording and transcription stop for the rest of the call');
      await fake(h, 'voice').talk(carrierId, 60);
      await fake(h, 'voice').hangup(carrierId);
      expect.equal(carried(h, carrierId).recordedSeconds, 60, 'nothing after the tap is recorded');
      const audio = await done(expect, rest(h, USER), P.RecordingGet, { callId: placed.id }, 'reading the recording');
      expect.ok(audio.stoppedAtSecond === 60 && audio.durationSeconds <= 60, 'the saved recording ends there');
    });
  },
  'phone.call.recording.ac4': async ({ h, expect }) => {
    await recorded(h, expect, async (mainId) => {
      const lines = (await entries(h, mainId)).length;
      const message = refused(expect, await call(rest(h, 'Acme Admin'), P.NumberUpdate, { id: mainId, recording: { notice: false } }), 'invalid_input', 'turning the recording notice off', 'recording.notice');
      mentions(expect, message, ['notice', 'required'], 'the error says the notice is required');
      expect.equal((await entries(h, mainId)).length, lines, 'nothing changes');
    });
  },
  'phone.call.recording.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect, { ownerId: userId(h, USER) });
    let callId = '';
    await recorded(h, expect, async (mainId) => {
      callId = (await talk(h, expect, { contactId: b.id, channelAccountId: mainId }, 30, 'Sam calls Bob')).call.id;
    });
    await withRole(h, KIM, 'assigned', async () => {
      refused(expect, await call(rest(h, KIM), P.RecordingGet, { callId }), 'not_found', "Kim plays Bob's recorded call by id");
    });
  },
  'phone.call.recording.ac6': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const lines = (await entries(h, main.id)).length;
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.NumberUpdate, { id: main.id, recording: { record: true } }), 'turning recording on without manage settings');
    });
    expect.equal((await entries(h, main.id)).length, lines, 'nothing changes');
  },
  'phone.call.recording.ac7': async ({ h, expect }) => {
    const admin = rest(h, 'Acme Admin');
    const before = (await done(expect, admin, PL.RetentionGet, {}, 'reading retention')).settings.find((s) => s.kind === 'recordings');
    await done(expect, admin, PL.RetentionSet, { kind: 'recordings', keep: 30 }, 'Acme keeps recordings for 30 days');
    try {
      const a = await ada(h, expect);
      const placed = await recorded(h, expect, async (mainId) => (await talk(h, expect, { contactId: a.id, channelAccountId: mainId }, 30, 'Sam calls Ada, recorded')).call);
      await done(expect, rest(h, USER), P.RecordingGet, { callId: placed.id }, 'the recording plays while it is new');
      await h.clock.advance(31 * DAY + 6 * HOUR);
      refused(expect, await call(rest(h, USER), P.RecordingGet, { callId: placed.id }), 'not_found', 'the 31-day-old recording is deleted');
      await callEntry(h, expect, a.id, (m) => m.call?.callId === placed.id && m.call.recordingState === 'expired', 'the call entry to say the recording expired');
    } finally {
      if (before) await done(expect, admin, PL.RetentionSet, { kind: 'recordings', keep: before.keep }, 'recordings kept as before, for later steps');
    }
  },
} satisfies Bindings;
