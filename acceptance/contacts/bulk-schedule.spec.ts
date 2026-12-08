// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { R, approvalOf, call, done, refused, rest } from '../_support/steps.ts';
import { BULK_TOOLS, HOUR, MINUTE, exactlyOnce, jobOf, later, nineTomorrow, outcomes, passInstant, recipients, sentCount, settled, sms, start, stops, untilJob, untilTexts } from './bulk-send.ts';

const SEND = sms('Our sale starts now');

export const uses: BindingFile['uses'] = {
  'contacts.bulk.schedule.ac1': BULK_TOOLS,
  'contacts.bulk.schedule.ac2': BULK_TOOLS,
  'contacts.bulk.schedule.ac3': [...BULK_TOOLS, 'records.bulk.cancel'],
  'contacts.bulk.schedule.ac4': BULK_TOOLS,
  'contacts.bulk.schedule.ac5': BULK_TOOLS,
  'contacts.bulk.schedule.ac6': [...BULK_TOOLS, 'approvals.get'],
};

export default {
  'contacts.bulk.schedule.ac1': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const at = nineTomorrow(h);
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, startAt: at }, 'scheduling an SMS for 9:00 tomorrow');
    expect.equal(job.status, 'scheduled', 'the send is scheduled');
    await passInstant(h, at, -MINUTE);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent before 9:00');
    await passInstant(h, at, MINUTE);
    await untilTexts(h, mark, set.phones, 200, 'the scheduled send');
    await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'at 9:00 each of the 200 gets one');
  },
  'contacts.bulk.schedule.ac2': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const at = nineTomorrow(h);
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, startAt: at }, 'scheduling an SMS for 9:00 tomorrow');
    const quitter = set.phones[0] ?? '';
    await stops(h, expect, quitter);
    await passInstant(h, at, MINUTE);
    const finished = await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones.slice(1), 'the other 199 get it');
    expect.equal(sentCount(h, mark, [quitter]), 0, 'the Contact who texted STOP gets nothing');
    expect.ok(/opt/i.test(outcomes(finished, 'skipped').get(set.ids[0] ?? '') ?? ''), 'and is skipped as opted out');
  },
  'contacts.bulk.schedule.ac3': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const at = nineTomorrow(h);
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, startAt: at }, 'scheduling an SMS for 9:00 tomorrow');
    await later(h, HOUR);
    await done(expect, sam, R.BulkCancel, { id: job.id }, 'cancelling it before 9:00');
    await passInstant(h, at, HOUR);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is ever sent');
    const cancelled = await jobOf(expect, sam, job.id);
    expect.equal([cancelled.status, cancelled.notStarted, cancelled.done], ['cancelled', 200, 0], 'the results show all 200 as not started');
  },
  'contacts.bulk.schedule.ac4': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const at = nineTomorrow(h);
    await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, startAt: at, batch: { size: 100, everyMinutes: 60 } }, 'scheduling for 9:00 in batches of 100 an hour');
    await passInstant(h, at, -MINUTE);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing before 9:00');
    await passInstant(h, at, MINUTE);
    await untilTexts(h, mark, set.phones, 100, 'the 9:00 batch');
    expect.equal(sentCount(h, mark, set.phones), 100, '100 get it at 9:00');
    await passInstant(h, at, HOUR + MINUTE);
    await untilTexts(h, mark, set.phones, 200, 'the 10:00 batch');
    exactlyOnce(expect, h, mark, set.phones, 'and the other 100 at 10:00');
  },
  'contacts.bulk.schedule.ac5': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const past = new Date(h.clock.now() - HOUR).toISOString();
    refused(expect, await call(rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: SEND, startAt: past }), 'invalid_input', 'scheduling for a time already past', 'startAt');
    await later(h, HOUR);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent');
  },
  'contacts.bulk.schedule.ac6': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const at = nineTomorrow(h);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: SEND, startAt: at }), 'the assistant schedules an SMS to 200 for 9:00 tomorrow');
    await passInstant(h, at, HOUR);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent, even when 9:00 passes');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'the schedule still waits for a person');
  },
} satisfies Bindings;
