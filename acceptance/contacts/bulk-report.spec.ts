// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, C, R, call, done, refused, rest } from '../_support/steps.ts';
import { BULK_TOOLS, HOUR, jobOf, later, outcomes, recipients, settled, sms, smsFake, start, textsBack, textsTo, untilJob, untilTexts } from './bulk-send.ts';

const SEND = sms('Spring menu is out');

export const uses: BindingFile['uses'] = {
  'contacts.bulk.report.ac1': [...BULK_TOOLS, 'contacts.dnd.set'],
  'contacts.bulk.report.ac2': BULK_TOOLS,
  'contacts.bulk.report.ac3': BULK_TOOLS,
  'contacts.bulk.report.ac4': [...BULK_TOOLS, 'records.bulk.list'],
};

export default {
  'contacts.bulk.report.ac1': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    for (const id of set.ids.slice(0, 3)) await done(expect, rest(h, 'Sam'), C.DndSet, { id, channels: ['sms'], on: true }, 'DND on SMS');
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const refusal = { code: '30007', message: 'Message filtered by the carrier' };
    smsFake(h).failNext(refusal);
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: { size: 100, everyMinutes: 60 } }, 'texting 200 in 2 batches');
    await untilTexts(h, mark, set.phones, 1, 'the first batch');
    await untilJob(h, expect, sam, job.id, (j) => j.done + j.failed + j.skipped >= 100, 'the first batch settling');
    smsFake(h).failNext(refusal);
    await later(h, HOUR);
    await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    const reached = [...textsTo(h, mark, set.phones).keys()].slice(0, 4);
    for (const phone of reached) await textsBack(h, expect, phone, 'Thanks, see you soon');
    const report = await untilJob(h, expect, sam, job.id, (j) => (j.replied ?? 0) >= 4, 'the replies counting');
    expect.equal(
      { sent: report.done, skipped: report.skipped, failed: report.failed, replied: report.replied },
      { sent: 195, skipped: 3, failed: 2, replied: 4 },
      'the report shows 195 sent, 3 skipped, 2 failed and 4 replied',
    );
    const results = report.results ?? [];
    expect.equal(new Set(results.map((r) => r.recordId)).size, 200, 'and lists each of the 200 with their result');
    expect.ok(results.every((r) => r.outcome === 'done' || r.reason), 'every Contact not sent to has its reason');
  },
  'contacts.bulk.report.ac2': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'texting 20');
    const finished = await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    await untilTexts(h, mark, set.phones, 20, 'the 20 texts');
    await later(h, 24 * HOUR);
    await textsBack(h, expect, set.phones[0] ?? '', 'Is the patio open?');
    const after = await untilJob(h, expect, sam, job.id, (j) => (j.replied ?? 0) > (finished.replied ?? 0), 'the late reply counting');
    expect.equal((after.replied ?? 0) - (finished.replied ?? 0), 1, "the report's replied count rises by one");
  },
  'contacts.bulk.report.ac3': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'texting 20');
    await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    const text = h.fakes.sms.sent.slice(mark).find((m) => m.to === set.phones[0]);
    if (!text) throw new Error('the first Contact got no text');
    await fake(h, 'sms').report(text.id, 'undelivered', { errorCode: '30003' });
    const report = await untilJob(h, expect, sam, job.id, (j) => j.failed >= 1, 'the failure counting');
    expect.equal([report.done, report.failed], [19, 1], 'the report shows 19 sent and 1 failed');
    const reason = outcomes(report, 'failed').get(set.ids[0] ?? '') ?? '';
    expect.ok(/30003|unreachable/i.test(reason), `with the carrier's reason: ${reason}`);
  },
  'contacts.bulk.report.ac4': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: SEND }, 'Sam texts 20');
    await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    const kim = rest(h, 'Kim');
    const listed = (await done(expect, kim, R.BulkList, {}, 'Kim lists bulk jobs')).jobs;
    expect.ok(!listed.some((j) => j.id === job.id), "Kim's list does not show Sam's send");
    refused(expect, await call(kim, R.BulkGet, { id: job.id, results: true }), 'not_found', "Kim opening Sam's send by id");
    const seen = await jobOf(expect, rest(h, ADMIN), job.id);
    expect.equal([seen.id, (seen.results ?? []).length], [job.id, 20], 'an Admin sees the report');
  },
} satisfies Bindings;
