// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, KIM, USER, channelAccount, without } from '../_support/messaging.ts';
import { CALL_TOOLS, P, UNDO, callEntry, carried, notes, ringIn, withNumber } from '../_support/phone.ts';
import { ADMIN, ada, bob, call, done, forbidden, mentions, refused, rest, userId, withRole } from '../_support/steps.ts';
import { M, query, row, settles, total, window } from '../reporting/helpers.ts';

const MAIN = 'Acme main number';
const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, ...UNDO, 'contacts.create'];
const WAV = { fileName: 'greeting.wav', contentType: 'audio/wav', contentBase64: Buffer.from('RIFF....WAVEfmt ').toString('base64') };

async function greetings(h: Harness): Promise<number> {
  const { rows } = await h.pools.migrator.query<{ n: string }>("SELECT count(*) AS n FROM activity_log WHERE action = 'voicemail.greeting.set'");
  return Number(rows[0]?.n ?? 0);
}

function ringsToVoicemail(h: Harness, users: string[]) {
  return { routing: { ring: { kind: 'users' as const, userIds: users.map((u) => userId(h, u)), mode: 'all-at-once' as const }, unanswered: { kind: 'voicemail' as const } } };
}

export const uses: BindingFile['uses'] = {
  'phone.voicemail.ac1': [...TOOLS, 'notifications.list'],
  'phone.voicemail.ac2': [...TOOLS, 'metrics.query'],
  'phone.voicemail.ac3': ACCOUNT_TOOLS,
  'phone.voicemail.ac4': [...TOOLS, 'calls.recording.get'],
  'phone.voicemail.ac5': ACCOUNT_TOOLS,
  'phone.voicemail.ac6': TOOLS,
};

export default {
  'phone.voicemail.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    await withNumber(h, expect, main.id, ringsToVoicemail(h, [USER, KIM]), async () => {
      const before = { sam: await notes(h, expect, USER, [a.id]), kim: await notes(h, expect, KIM, [a.id]) };
      const { carrierId, callId } = await ringIn(h, expect, a, MAIN);
      await fake(h, 'voice').noAnswer(carrierId);
      await fake(h, 'voice').leaveVoicemail(carrierId, 30, 'Hi, it is Ada, please call me back.');
      const entry = await callEntry(h, expect, a.id, (m) => m.kind === 'voicemail' && m.call?.callId === callId && m.call.recording, "a voicemail with the recording in Ada's conversation");
      expect.equal(entry.call?.durationSeconds, 30, 'the voicemail holds the 30-second message');
      const ids = [a.id, callId, entry.id];
      expect.ok((await notes(h, expect, USER, ids)) > before.sam && (await notes(h, expect, KIM, ids)) > before.kim, 'Sam and Kim get a Notification');
    });
  },
  'phone.voicemail.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    const { period, value: callId } = await withNumber(h, expect, main.id, ringsToVoicemail(h, [USER]), () =>
      window(h, async () => {
        const rung = await ringIn(h, expect, a, MAIN);
        await fake(h, 'voice').noAnswer(rung.carrierId);
        await fake(h, 'voice').leaveVoicemail(rung.carrierId, 20, 'Hi, it is Ada.');
        await fake(h, 'voice').hangup(rung.carrierId);
        return rung.callId;
      }),
    );
    const entry = await callEntry(h, expect, a.id, (m) => m.call?.callId === callId && m.kind === 'voicemail', "the call in Ada's conversation, as a voicemail");
    expect.ok(entry.call?.result !== 'answered' && (entry.call?.answeredBy ?? null) === null, `in the conversation it is missed, never answered (result ${entry.call?.result}, answered by ${entry.call?.answeredBy ?? 'nobody'})`);
    let report: Awaited<ReturnType<typeof query>> | null = null;
    await settles(
      async () => {
        report = await query(expect, rest(h, USER), { metric: M.METRICS.calls, period, breakdowns: ['status'], filter: { field: 'direction', op: 'is', value: 'inbound' } }, 'the call Metrics');
        return total(report);
      },
      (n) => n >= 1,
      'the call to be counted',
    );
    const counted = report as unknown as Awaited<ReturnType<typeof query>>;
    expect.equal([row(counted, 'status', 'voicemail'), row(counted, 'status', 'answered')], [1, 0], 'in the call Metrics it counts as a voicemail, never as answered');
  },
  'phone.voicemail.ac3': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    await done(expect, rest(h, ADMIN), P.GreetingSet, { numberId: main.id, text: 'You have reached Acme.' }, 'giving the number a greeting');
    const count = await greetings(h);
    const message = refused(
      expect,
      await call(rest(h, ADMIN), P.GreetingSet, { numberId: main.id, audio: { fileName: 'greeting.exe', contentType: 'application/x-msdownload', contentBase64: 'TVqQAAMAAAA=' } }),
      'invalid_input',
      'uploading a greeting of an unsupported type',
      'audio.contentType',
    );
    mentions(expect, message, ['MP3', 'WAV'], 'the error names the accepted types');
    expect.equal(await greetings(h), count, 'the old greeting stays');
  },
  'phone.voicemail.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect, { ownerId: userId(h, USER) });
    const main = await channelAccount(h, expect, MAIN);
    let callId = '';
    await withNumber(h, expect, main.id, ringsToVoicemail(h, [USER]), async () => {
      const rung = await ringIn(h, expect, b, MAIN);
      callId = rung.callId;
      await fake(h, 'voice').noAnswer(rung.carrierId);
      await fake(h, 'voice').leaveVoicemail(rung.carrierId, 10, 'Bob here.');
      await callEntry(h, expect, b.id, (m) => m.kind === 'voicemail' && m.call?.callId === rung.callId, "Bob's voicemail");
    });
    await withRole(h, KIM, 'assigned', async () => {
      refused(expect, await call(rest(h, KIM), P.RecordingGet, { callId }), 'not_found', "Kim plays Bob's voicemail by id");
    });
  },
  'phone.voicemail.ac5': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    await done(expect, rest(h, ADMIN), P.GreetingSet, { numberId: main.id, text: 'You have reached Acme.' }, 'giving the number a greeting');
    const count = await greetings(h);
    await withRole(h, USER, without('phone', []), async () => {
      forbidden(expect, await call(rest(h, USER), P.GreetingSet, { numberId: main.id, text: 'Hello from Sam' }), "changing the number's greeting without manage settings");
    });
    expect.equal(await greetings(h), count, 'the greeting is unchanged');
  },
  'phone.voicemail.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await channelAccount(h, expect, MAIN);
    const mine = await done(expect, rest(h, USER), P.GreetingSet, { audio: WAV }, 'Sam records his own greeting');
    expect.equal(mine.owner, { kind: 'user', id: userId(h, USER) }, "the greeting is Sam's");
    await withNumber(h, expect, main.id, { routing: { ring: { kind: 'user', userId: userId(h, USER) }, unanswered: { kind: 'voicemail' } } }, async () => {
      const { carrierId } = await ringIn(h, expect, a, MAIN);
      await fake(h, 'voice').noAnswer(carrierId);
      expect.equal(carried(h, carrierId).voicemailGreeting, `user:${userId(h, USER)}`, "Contacts who reach Sam's voicemail hear his greeting");
      await fake(h, 'voice').hangup(carrierId);
    });
  },
} satisfies Bindings;
