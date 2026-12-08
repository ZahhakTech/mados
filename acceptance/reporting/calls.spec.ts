// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, channelAccount, numberOf } from '../_support/messaging.ts';
import { CALL_TOOLS, P, UNDO, ringIn, withNumber } from '../_support/phone.ts';
import { BIRCH_ADMIN, MISSING, done, forbidden, mentions, refused, rest, userId, withRole } from '../_support/steps.ts';
import { ASSIGNED_REPORTING, CONTACT_TOOLS, KIM, M, USER, newContacts, query, row, settles, stepTag, total, window, withoutReporting, type Contact } from './helpers.ts';

const MAIN = 'Acme main number';
const TOOLS = [...ACCOUNT_TOOLS, ...CALL_TOOLS, ...UNDO, ...CONTACT_TOOLS, 'phone-numbers.update', 'calls.answer'];

export const uses: BindingFile['uses'] = {
  'reporting.calls.report.ac1': TOOLS,
  'reporting.calls.report.ac2': TOOLS,
  'reporting.calls.report.ac3': TOOLS,
  'reporting.calls.report.ac4': [...CONTACT_TOOLS],
  'reporting.calls.report.ac5': [...TOOLS, 'calls.recording.get'],
  'reporting.calls.report.ac6': [...CONTACT_TOOLS],
  'reporting.calls.report.ac7': TOOLS,
};

async function routed<T>(h: Harness, expect: Expect, fn: () => Promise<T>, record = false): Promise<T> {
  const main = await channelAccount(h, expect, MAIN);
  const routing = { ring: { kind: 'user' as const, userId: userId(h, USER) }, unanswered: { kind: 'voicemail' as const } };
  return withNumber(h, expect, main.id, { routing, ...(record ? { recording: { record: true, transcribe: false, notice: true } } : {}) }, fn);
}

async function answered(h: Harness, expect: Expect, c: Contact, seconds = 60): Promise<string> {
  const { carrierId, callId } = await ringIn(h, expect, c, MAIN);
  await done(expect, rest(h, USER), P.CallAnswer, { id: callId }, 'Sam answers');
  await fake(h, 'voice').talk(carrierId, seconds);
  await fake(h, 'voice').hangup(carrierId);
  return callId;
}

async function voicemail(h: Harness, expect: Expect, c: Contact): Promise<void> {
  const { carrierId } = await ringIn(h, expect, c, MAIN);
  await fake(h, 'voice').noAnswer(carrierId);
  await fake(h, 'voice').leaveVoicemail(carrierId, 15, 'Please call me back.');
  await fake(h, 'voice').hangup(carrierId);
}

async function missed(h: Harness, c: { phone: string | null }, to = numberOf(MAIN)): Promise<void> {
  if (!c.phone) throw new Error('the caller has no phone');
  const rung = await fake(h, 'voice').ring({ from: c.phone, to });
  await fake(h, 'voice').hangup(rung.externalId);
}

async function callers(h: Harness, expect: Expect, n: number, options: { ownerId?: string; subAccount?: string } = {}) {
  return newContacts(h, expect, n, stepTag('caller'), { phone: true, ...options });
}

async function byStatus(h: Harness, expect: Expect, period: { from: string; to: string }, until: (total: number) => boolean, who = USER, subAccount = 'Acme') {
  let last: Awaited<ReturnType<typeof query>> | null = null;
  await settles(
    async () => {
      last = await query(expect, rest(h, who, subAccount), { metric: M.METRICS.calls, period, breakdowns: ['status'], filter: { field: 'direction', op: 'is', value: 'inbound' } }, 'the call report');
      return total(last);
    },
    until,
    'the calls to be counted',
  );
  if (!last) throw new Error('no call report');
  return last as Awaited<ReturnType<typeof query>>;
}

export default {
  'reporting.calls.report.ac1': async ({ h, expect }) => {
    const people = await callers(h, expect, 10);
    const { period } = await routed(h, expect, () =>
      window(h, async () => {
        for (const c of people.slice(0, 6)) await answered(h, expect, c);
        for (const c of people.slice(6, 9)) await voicemail(h, expect, c);
        for (const c of people.slice(9)) await missed(h, c);
      }),
    );
    const report = await byStatus(h, expect, period, (n) => n >= 10);
    expect.equal(
      [total(report), row(report, 'status', 'answered'), row(report, 'status', 'voicemail'), row(report, 'status', 'missed')],
      [10, 6, 3, 1],
      'it shows 6 answered, 3 voicemails and 1 missed, no voicemail counted as answered',
    );
    expect.ok(report.rows.every((r) => ['answered', 'voicemail', 'missed'].includes(r.key['status'] ?? '')), 'and no voicemail counted as completed under any other status');
    const rate = await query(expect, rest(h, USER), { metric: M.METRICS.answerRate, period }, 'the answer rate');
    expect.ok(Math.abs(total(rate) - 0.6) < 1e-9, `an answer rate of 60% (got ${total(rate)})`);
  },
  'reporting.calls.report.ac2': async ({ h, expect }) => {
    const [caller] = await callers(h, expect, 1);
    if (!caller) throw new Error('no caller');
    const { period } = await routed(h, expect, () => window(h, () => answered(h, expect, caller, 245)));
    const talk = await settles(
      async () => total(await query(expect, rest(h, USER), { metric: M.METRICS.talkSeconds, period }, 'talk time')),
      (s) => s > 0,
      'the call to be counted',
    );
    expect.equal(talk, 245, 'its talk time is 4 minutes 5 seconds');
  },
  'reporting.calls.report.ac3': async ({ h, expect }) => {
    const [regular, ada] = await callers(h, expect, 2);
    if (!regular || !ada) throw new Error('no callers');
    await missed(h, regular);
    await byStatus(h, expect, { from: new Date(Date.parse(regular.createdAt) - 1).toISOString(), to: new Date(Date.now() + 60_000).toISOString() }, (n) => n >= 1);
    const { period } = await window(h, async () => {
      await missed(h, ada);
      await missed(h, ada);
      await missed(h, regular);
    });
    await byStatus(h, expect, period, (n) => n >= 3);
    const first = await query(expect, rest(h, USER), { metric: M.METRICS.firstTimeCallers, period }, 'people calling for the first time');
    expect.equal(total(first), 1, 'Ada counts once, and the earlier caller not at all');
  },
  'reporting.calls.report.ac4': async ({ h, expect }) => {
    await withRole(h, KIM, withoutReporting(['view']), async () => {
      forbidden(expect, await rest(h, KIM).call(M.MetricQuery.name, { metric: M.METRICS.calls, period: { preset: 'yesterday' } }), 'opening the call report without view in Reporting');
    });
  },
  'reporting.calls.report.ac5': async ({ h, expect }) => {
    const kims = await callers(h, expect, 2, { ownerId: userId(h, KIM) });
    const others = await callers(h, expect, 8);
    const ids: { own: string[]; other: string[] } = { own: [], other: [] };
    const { period } = await routed(
      h,
      expect,
      () =>
        window(h, async () => {
          for (const c of kims) ids.own.push(await answered(h, expect, c, 30));
          for (const c of others) ids.other.push(await answered(h, expect, c, 30));
        }),
      true,
    );
    await byStatus(h, expect, period, (n) => n >= 10);
    await withRole(h, KIM, ASSIGNED_REPORTING, async () => {
      const report = await query(expect, rest(h, KIM), { metric: M.METRICS.calls, period, filter: { field: 'direction', op: 'is', value: 'inbound' } }, 'Kim opens the call report');
      expect.equal(total(report), 2, 'it counts her 2');
      for (const id of ids.own) await done(expect, rest(h, KIM), P.RecordingGet, { callId: id }, 'her recording plays');
      for (const id of ids.other) expect.refused(await rest(h, KIM).call(P.RecordingGet.name, { callId: id }), 'not_found', "another Contact's recording does not play");
    });
  },
  'reporting.calls.report.ac6': async ({ h, expect }) => {
    const outcome = await rest(h, USER).call(M.MetricQuery.name, { metric: M.METRICS.calls, period: { preset: 'yesterday' }, filter: { field: 'numberId', op: 'is', value: MISSING } });
    const message = refused(expect, outcome, 'invalid_input', 'filtering by a number Acme does not hold', 'filter');
    mentions(expect, message, ['not found'], 'the error says the number is not found');
  },
  'reporting.calls.report.ac7': async ({ h, expect }) => {
    await channelAccount(h, expect, MAIN);
    await channelAccount(h, expect, 'Birch main number');
    const acme = await callers(h, expect, 2);
    const [birchCaller] = await callers(h, expect, 1, { subAccount: 'Birch' });
    if (!birchCaller) throw new Error('no caller');
    const { period } = await window(h, async () => {
      for (const c of acme) await missed(h, c);
      await missed(h, birchCaller, numberOf('Birch main number'));
    });
    await byStatus(h, expect, period, (n) => n >= 2);
    const birch = await byStatus(h, expect, period, (n) => n >= 1, BIRCH_ADMIN, 'Birch');
    expect.equal(total(birch), 1, "only Birch's call counts");
  },
} satisfies Bindings;
