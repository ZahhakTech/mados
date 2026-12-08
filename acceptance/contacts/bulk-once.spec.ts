// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { P, as } from '../_support/platform.ts';
import { OWNER, R, call, done, mentions, rest, shaped } from '../_support/steps.ts';
import { APP_TOOLS, appIn } from '../records/principals.ts';
import { BULK_TOOLS, HOUR, MINUTE, exactlyOnce, later, outcomes, recipients, recover, sentCount, settled, sms, smsFake, start, textsTo, untilJob, untilTexts } from './bulk-send.ts';

const SEND = sms('Your table is ready');

export const uses: BindingFile['uses'] = {
  'contacts.bulk.once.ac2': BULK_TOOLS,
  'contacts.bulk.once.ac3': [...BULK_TOOLS, 'needs-attention.list'],
  'contacts.bulk.once.ac4': [...BULK_TOOLS, 'records.bulk.list'],
  'contacts.bulk.once.ac5': BULK_TOOLS,
  'contacts.bulk.once.ac6': BULK_TOOLS,
  'contacts.bulk.once.ac7': [...BULK_TOOLS, ...APP_TOOLS],
  'contacts.bulk.once.ac8': BULK_TOOLS,
};

export const pending: BindingFile['pending'] = {
  'contacts.bulk.once.ac1':
    'a load step: 100,000 Contacts sent to with crashes on the way runs in tests/scale/bulk-send.test.ts on a large test machine (pnpm check:one tests/scale/bulk-send.test.ts)',
};

export default {
  'contacts.bulk.once.ac2': async ({ h, expect }) => {
    const set = await recipients(h, expect, 1000);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    smsFake(h).behaveNext('crash-after-accept');
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: { size: 250, everyMinutes: 10 } }, 'texting 1,000 in batches of 250 every 10 minutes');
    await untilTexts(h, mark, set.phones, 250, 'the first batch reaching the provider');
    for (let batch = 2; batch <= 4; batch++) {
      smsFake(h).behaveNext('crash-after-accept');
      await later(h, 10 * MINUTE);
      await untilTexts(h, mark, set.phones, batch * 250, `batch ${batch} reaching the provider`);
    }
    await recover(h);
    const finished = await untilJob(h, expect, sam, job.id, settled, 'the send finishing after recovery');
    exactlyOnce(expect, h, mark, set.phones, 'each of the 1,000 has exactly one text');
    expect.equal([finished.done, finished.failed], [1000, 0], 'the job reports 1,000 sent and none failed');
  },
  'contacts.bulk.once.ac3': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    smsFake(h).behaveNext('drop-before-accept');
    const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: sms('Our spring sale starts today', 'marketing') }, 'a marketing SMS to 20');
    await untilTexts(h, mark, set.phones, 19, 'the 19 the provider took');
    await recover(h);
    await later(h, HOUR);
    await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing after recovery');
    const reached = textsTo(h, mark, set.phones);
    const dropped = set.phones.filter((p) => !reached.has(p));
    expect.equal(dropped.length, 1, 'after recovery the dropped marketing text is not sent again');
    exactlyOnce(expect, h, mark, set.phones.filter((p) => !dropped.includes(p)), 'each of the other 19 has exactly one');
    const droppedId = set.ids[set.phones.indexOf(dropped[0] ?? '')] ?? '';
    const items = (await done(expect, as(h, OWNER, null), P.NeedsAttentionList, { wholeAccount: true }, "reading Harbor's Needs attention")).items;
    expect.equal(items.filter((i) => JSON.stringify(i).includes(job.id) || JSON.stringify(i).includes(droppedId)).length, 0, 'Needs attention stays empty of it');
  },
  'contacts.bulk.once.ac8': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    smsFake(h).behaveNext('drop-before-accept');
    const job = await start(h, expect, { kind: 'contact', selection: { ids: set.ids }, action: sms('Your table is ready', 'informational:appointments') }, 'an appointments SMS to 20');
    await untilTexts(h, mark, set.phones, 19, 'the 19 the provider took');
    await recover(h);
    await untilTexts(h, mark, set.phones, 20, 'the dropped text going once the lookup proves it never went');
    await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing after recovery');
    exactlyOnce(expect, h, mark, set.phones, 'after recovery the dropped text goes once, and each of the 20 has exactly one');
  },
  'contacts.bulk.once.ac4': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const input = { kind: 'contact', selection: { ids: set.ids }, action: SEND } as const;
    const jobIds = async () => new Set((await done(expect, sam, R.BulkList, {}, 'listing bulk jobs')).jobs.map((j) => j.id));
    const before = await jobIds();
    const operationId = randomUUID();
    const first = await call(sam, R.BulkStart, input, { operationId, loseFirstReply: true });
    const again = shaped(expect, R.BulkStart, await call(sam, R.BulkStart, input, { operationId }), 'the retry under the same operation id');
    if (first.ok) expect.equal((first.data as { id: string }).id, again.id, "the client's own retry got the same job");
    await recover(h);
    await untilJob(h, expect, sam, again.id, settled, 'the send finishing');
    expect.equal([...(await jobIds())].filter((id) => !before.has(id)), [again.id], 'there is one job');
    exactlyOnce(expect, h, mark, set.phones, 'each of the 20 gets exactly one text');
  },
  'contacts.bulk.once.ac5': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    const twice = set.ids[0] ?? '';
    const job = await start(h, expect, { kind: 'contact', selection: { ids: [...set.ids, twice] }, action: SEND }, 'texting a selection naming one Contact twice');
    const finished = await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'that Contact gets one text, like the other 19');
    expect.equal(finished.total, 20, 'the job counts 20 recipients');
  },
  'contacts.bulk.once.ac6': async ({ h, expect }) => {
    const set = await recipients(h, expect, 100);
    const mark = h.fakes.sms.sent.length;
    const refusal = { code: '30007', message: 'Message filtered by the carrier' };
    smsFake(h).failNext(refusal);
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND, batch: { size: 50, everyMinutes: 10 } }, 'texting 100 in 2 batches');
    await untilTexts(h, mark, set.phones, 49, 'the first batch');
    smsFake(h).failNext(refusal);
    await later(h, 10 * MINUTE);
    await recover(h);
    await later(h, 60 * MINUTE);
    const finished = await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    const failed = outcomes(finished, 'failed');
    expect.equal(failed.size, 2, 'those 2 fail');
    for (const reason of failed.values()) mentions(expect, reason, ['filtered'], "with the provider's reason");
    const failedPhones = set.phones.filter((_, i) => failed.has(set.ids[i] ?? ''));
    expect.equal(sentCount(h, mark, failedPhones), 0, 'and are never retried');
    exactlyOnce(expect, h, mark, set.phones.filter((p) => !failedPhones.includes(p)), 'the other 98 have one text each');
  },
  'contacts.bulk.once.ac7': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const scopes = ['contacts.view', 'contacts.edit', 'conversations.view', 'conversations.send', 'sensitive.bulk-send'];
    const app = await appIn(h, expect, scopes, scopes);
    const mark = h.fakes.sms.sent.length;
    const input = { kind: 'contact', selection: { filter: set.filter }, action: SEND } as const;
    const operationId = randomUUID();
    const first = shaped(expect, R.BulkStart, await call(app.driver, R.BulkStart, input, { operationId }), 'the App texts 200 Contacts through REST');
    const again = shaped(expect, R.BulkStart, await call(app.driver, R.BulkStart, input, { operationId }), 'and retries under the same operation id');
    expect.equal(again.id, first.id, 'there is one job');
    await untilJob(h, expect, app.driver, first.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'each of the 200 gets exactly one text');
  },
} satisfies Bindings;
