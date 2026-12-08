// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, ownSender } from '../_support/email.ts';
import type { Filter } from '../contracts/shared.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, OWNER, C, R, approvalOf, approve, call, done, mentions, rest } from '../_support/steps.ts';
import { record, withdraw } from '../consent/support.ts';
import { BULK_TOOLS, HOUR, exactlyOnce, later, outcomes, recipients, sentCount, settled, sms, smsFake, start, stops, textsTo, untilJob, untilTexts } from './bulk-send.ts';

const BODY = 'Spring sale this week';

const texting = (h: Harness, expect: Expect, filter: Filter, batch?: { size: number; everyMinutes: number }) =>
  start(h, expect, { kind: 'contact', selection: { filter }, action: sms(BODY), ...(batch ? { batch } : {}) }, 'texting the selection');

export const uses: BindingFile['uses'] = {
  'contacts.bulk.consent.ac1': BULK_TOOLS,
  'contacts.bulk.consent.ac2': [...BULK_TOOLS, 'contacts.update', 'contacts.settings.update'],
  'contacts.bulk.consent.ac3': [...BULK_TOOLS, ...SENDER_TOOLS, ...MARKETING_TOOLS, 'email-senders.update'],
  'contacts.bulk.consent.ac4': BULK_TOOLS,
  'contacts.bulk.consent.ac5': [...BULK_TOOLS, 'approvals.decide'],
  'contacts.bulk.consent.ac6': [...BULK_TOOLS, 'consent.record', 'consent.withdraw'],
  'contacts.bulk.consent.ac7': [...BULK_TOOLS, 'consent.record', 'consent.withdraw'],
};

async function marketingOptOut(h: Harness, expect: Expect) {
  const set = await recipients(h, expect, 10, { names: ['Ada'] });
  const ada = set.ids[0] ?? '';
  await record(h, expect, { contactId: ada, channel: 'sms', purpose: 'informational:appointments', source: 'booking', wording: 'Text me about my appointments.' }, 'Ada asks for appointment texts');
  await withdraw(h, expect, { contactId: ada, channel: 'sms', purpose: 'marketing', method: 'staff-request', words: 'No more offers by text, please' }, 'Ada tells Sam: no more marketing texts');
  return set;
}

export default {
  'contacts.bulk.consent.ac1': async ({ h, expect }) => {
    const set = await recipients(h, expect, 300);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const job = await texting(h, expect, set.filter, { size: 100, everyMinutes: 60 });
    await untilTexts(h, mark, set.phones, 100, 'the first batch');
    const reached = textsTo(h, mark, set.phones);
    const waiting = set.phones.filter((p) => !reached.has(p));
    const quitters = waiting.slice(-2);
    for (const phone of quitters) await stops(h, expect, phone);
    await later(h, HOUR);
    await later(h, HOUR);
    const finished = await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    expect.equal(sentCount(h, mark, quitters), 0, 'the 2 who texted STOP get nothing');
    exactlyOnce(expect, h, mark, set.phones.filter((p) => !quitters.includes(p)), 'the other 298 get one SMS each');
    const skipped = outcomes(finished, 'skipped');
    const quitterIds = quitters.map((p) => set.ids[set.phones.indexOf(p)] ?? '');
    expect.equal([...skipped.keys()].sort(), [...quitterIds].sort(), 'the 2 are skipped');
    for (const id of quitterIds) mentions(expect, skipped.get(id) ?? '', ['opt'], 'with the opt-out reason');
    expect.equal(finished.skipped, 2, 'and counted as skipped');
  },
  'contacts.bulk.consent.ac2': async ({ h, expect }) => {
    const set = await recipients(h, expect, 10);
    const shared = set.phones[8] ?? '';
    const twin = set.ids[9] ?? '';
    await done(expect, rest(h, ADMIN), C.SettingsUpdate, { duplicates: 'allowed' }, 'duplicates are allowed in Acme');
    await done(expect, rest(h, OWNER), C.ContactUpdate, { id: twin, phone: shared }, 'a second Contact gets the same number');
    await stops(h, expect, shared);
    const mark = h.fakes.sms.sent.length;
    const job = await untilJob(h, expect, rest(h, 'Sam'), (await texting(h, expect, set.filter)).id, settled, 'the send finishing');
    expect.equal(sentCount(h, mark, [shared]), 0, 'the number gets nothing');
    const skipped = outcomes(job, 'skipped');
    for (const id of [set.ids[8] ?? '', twin]) {
      expect.ok(skipped.has(id), 'both Contacts sharing it are skipped');
      mentions(expect, skipped.get(id) ?? '', ['opt'], 'as opted out');
    }
    exactlyOnce(expect, h, mark, set.phones.slice(0, 8), 'the other 8 get one each');
  },
  'contacts.bulk.consent.ac3': async ({ h, expect }) => {
    const hello = await ownSender(h, expect);
    await marketingReady(h, expect);
    await done(expect, rest(h, ADMIN), E.SenderUpdate, { id: hello.id, default: 'sub-account' }, `${hello.address} is the default sender`);
    const set = await recipients(h, expect, 10, { names: ['Ada'] });
    await stops(h, expect, set.phones[0] ?? '');
    const mark = fake(h, 'email').sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'send', channel: 'email', subject: 'Spring hours', body: 'Our spring hours are 9 to 5.' } }, 'emailing the selection');
    await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the bulk email finishing');
    const ada = mailTo(h, mark, set.emails[0] ?? '');
    expect.equal(ada.length, 1, 'Ada gets the email too, because STOP stopped only texts');
    expect.ok(ada.every((m) => m.from.toLowerCase().includes(hello.address)), 'from the default sender');
  },
  'contacts.bulk.consent.ac4': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    smsFake(h).failNext({ code: '21610', message: 'Attempt to send to unsubscribed recipient' });
    const job = await untilJob(h, expect, sam, (await texting(h, expect, set.filter)).id, settled, 'the send finishing');
    const failed = outcomes(job, 'failed');
    expect.equal(failed.size, 1, 'that text fails');
    const [blockedId, reason] = [...failed][0] ?? ['', ''];
    mentions(expect, reason, ['START'], 'with a reason saying the Contact must text START');
    await later(h, HOUR);
    expect.equal(sentCount(h, mark, set.phones), 19, 'it is never retried: the other 19 went once');
    const again = await untilJob(h, expect, sam, (await texting(h, expect, set.filter)).id, settled, 'the second send finishing');
    const skipped = outcomes(again, 'skipped');
    expect.ok(skipped.has(blockedId), 'the second send skips that Contact');
    mentions(expect, skipped.get(blockedId) ?? '', ['opt'], 'as opted out');
  },
  'contacts.bulk.consent.ac5': async ({ h, expect }) => {
    const set = await recipients(h, expect, 30);
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const input = { kind: 'contact', selection: { ids: set.ids }, action: sms(BODY) } as const;
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, input), 'the assistant texts 30 Contacts');
    await approve(h, expect, approvalId);
    const quitters = set.phones.slice(0, 2);
    for (const phone of quitters) await stops(h, expect, phone);
    const mark = h.fakes.sms.sent.length;
    const started = expect.done<{ id: string }>(await call(assistant, R.BulkStart, input, { approvalId }), 'the approved send runs');
    const job = await untilJob(h, expect, assistant, started.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones.slice(2), '28 get the SMS');
    expect.equal(sentCount(h, mark, quitters), 0, 'the 2 who texted STOP get nothing');
    const skipped = outcomes(job, 'skipped');
    for (const id of set.ids.slice(0, 2)) mentions(expect, skipped.get(id) ?? '', ['opt'], 'skipped as opted out');
  },
  'contacts.bulk.consent.ac6': async ({ h, expect }) => {
    const set = await marketingOptOut(h, expect);
    const mark = h.fakes.sms.sent.length;
    const job = await untilJob(h, expect, rest(h, 'Sam'), (await texting(h, expect, set.filter)).id, settled, 'the send, naming no purpose, finishing');
    const adaPhone = set.phones[0] ?? '';
    expect.equal(sentCount(h, mark, [adaPhone]), 0, 'it goes as marketing: Ada gets nothing');
    mentions(expect, outcomes(job, 'skipped').get(set.ids[0] ?? '') ?? '', ['opt'], 'Ada is skipped with the opt-out reason');
    exactlyOnce(expect, h, mark, set.phones.slice(1), 'the other 9 get one each');
  },
  'contacts.bulk.consent.ac7': async ({ h, expect }) => {
    const set = await marketingOptOut(h, expect);
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: sms('Your appointment is tomorrow at 10', 'informational:appointments') }, 'an appointments SMS to the selection');
    const finished = await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'all 10 get it, Ada too, because her opt-out covers marketing only');
    expect.equal(finished.skipped, 0, 'nobody is skipped');
  },
} satisfies Bindings;
