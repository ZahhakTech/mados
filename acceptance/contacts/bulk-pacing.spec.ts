// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { numberOf } from '../_support/messaging.ts';
import { R, call, contactRights, done, refused, rest, withRole } from '../_support/steps.ts';
import { BULK_TOOLS, HOUR, MINUTE, exactlyOnce, jobOf, later, recipients, sentCount, settled, sms, smsFake, start, untilJob, untilTexts } from './bulk-send.ts';

const SEND = sms('Doors open at 9 tomorrow');
const PACE = { size: 100, everyMinutes: 60 };

export const uses: BindingFile['uses'] = {
  'contacts.bulk.pacing.ac1': BULK_TOOLS,
  'contacts.bulk.pacing.ac2': BULK_TOOLS,
  'contacts.bulk.pacing.ac3': [...BULK_TOOLS, 'records.bulk.cancel'],
  'contacts.bulk.pacing.ac4': BULK_TOOLS,
  'contacts.bulk.pacing.ac5': BULK_TOOLS,
};

export default {
  'contacts.bulk.pacing.ac1': async ({ h, expect }) => {
    const set = await recipients(h, expect, 1000);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const started = h.clock.now();
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: PACE }, 'texting 1,000 in batches of 100 an hour');
    await untilTexts(h, mark, set.phones, 100, 'the first batch');
    expect.equal(sentCount(h, mark, set.phones), 100, '100 go at once');
    for (let hour = 1; hour <= 9; hour++) {
      await later(h, Math.max(0, started + hour * HOUR - MINUTE - h.clock.now()));
      expect.equal(sentCount(h, mark, set.phones), hour * 100, `none early: still ${hour * 100} a minute before hour ${hour}`);
      await later(h, MINUTE);
      await untilTexts(h, mark, set.phones, (hour + 1) * 100, `batch ${hour + 1}`);
      expect.equal(sentCount(h, mark, set.phones), (hour + 1) * 100, `100 more after hour ${hour}`);
    }
    const finished = await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'all 1,000 have one each');
    expect.equal(finished.done, 1000, 'the job reports 1,000 sent');
  },
  'contacts.bulk.pacing.ac2': async ({ h, expect }) => {
    const set = await recipients(h, expect, 500);
    const mark = h.fakes.sms.sent.length;
    smsFake(h).throttle(numberOf('Acme main number'), 50);
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND }, 'texting 500 at once');
    for (let i = 0; i < 5 && sentCount(h, mark, set.phones) < 500; i++) await later(h, 2 * MINUTE);
    const finished = await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'those 50 go after the wait, and each of the 500 gets exactly one');
    expect.equal([finished.done, finished.failed], [500, 0], 'none fails');
  },
  'contacts.bulk.pacing.ac3': async ({ h, expect }) => {
    const set = await recipients(h, expect, 1000);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: PACE }, 'texting 1,000 in 10 batches');
    await untilTexts(h, mark, set.phones, 100, 'batch 1');
    for (let batch = 2; batch <= 3; batch++) {
      await later(h, HOUR);
      await untilTexts(h, mark, set.phones, batch * 100, `batch ${batch}`);
    }
    await done(expect, sam, R.BulkCancel, { id: job.id }, 'cancelling after 3 batches');
    await later(h, 5 * HOUR);
    expect.equal(sentCount(h, mark, set.phones), 300, 'no more messages go, even hours later');
    const cancelled = await jobOf(expect, sam, job.id);
    expect.equal([cancelled.status, cancelled.done, cancelled.notStarted], ['cancelled', 300, 700], 'the results show 300 sent and 700 not started');
  },
  'contacts.bulk.pacing.ac4': async ({ h, expect }) => {
    const set = await recipients(h, expect, 300);
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: PACE }, 'Sam texts 300 in batches of 100 an hour');
    await untilTexts(h, mark, set.phones, 100, 'the first batch');
    await withRole(h, 'Sam', { rights: contactRights(['send'], 'conversations') }, async () => {
      await later(h, HOUR);
      await later(h, HOUR);
      await later(h, HOUR);
    });
    expect.equal(sentCount(h, mark, set.phones), 100, 'no later batch goes: only the first 100 got the SMS');
    await later(h, 3 * HOUR);
    expect.equal(sentCount(h, mark, set.phones), 100, 'nothing more goes once his Role is restored');
    const after = await jobOf(expect, rest(h, 'Sam'), job.id);
    expect.equal(after.done, 100, 'the job reports only the first 100 sent');
  },
  'contacts.bulk.pacing.ac5': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    refused(expect, await call(rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: { size: 0, everyMinutes: 60 } }), 'invalid_input', 'texting in batches of 0', 'batch.size');
    await later(h, HOUR);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent');
  },
} satisfies Bindings;
