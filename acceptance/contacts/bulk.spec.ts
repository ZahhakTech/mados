// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { P, as } from '../_support/platform.ts';
import { code, standIn } from '../_support/wallet.ts';
import { fundHarbor } from '../_support/wallet-sends.ts';
import { numberOf } from '../_support/messaging.ts';
import { ADMIN, C, OWNER, R, approvalOf, approve, call, contactRights, done, forbidden, mentions, rest, tagSet, waitJob, withRole } from '../_support/steps.ts';
import { APP_TOOLS, appIn } from '../records/principals.ts';
import { BULK_TOOLS, HOUR, exactlyOnce, later, outcomes, recipients, sentCount, settled, sms, start, textsTo, untilJob, untilTexts } from './bulk-send.ts';

const BODY = 'Our spring hours are 9 to 5.';
const SEND = sms(BODY);
const TOOLS = BULK_TOOLS;

export const uses: BindingFile['uses'] = {
  'contacts.bulk.send.ac1': [...TOOLS, 'contacts.dnd.set'],
  'contacts.bulk.send.ac2': TOOLS,
  'contacts.bulk.send.ac3': [...TOOLS, 'approvals.get', 'approvals.decide'],
  'contacts.bulk.send.ac4': [...APP_TOOLS],
  'contacts.bulk.send.ac5': [...TOOLS, 'needs-attention.list'],
  'contacts.bulk.send.ac6': [...TOOLS, 'records.smart-lists.save'],
  'contacts.bulk.send.ac7': [...TOOLS, 'records.smart-lists.save', 'contacts.delete'],
  'contacts.bulk.send.ac8': TOOLS,
  'contacts.bulk.send.ac9': TOOLS,
  'contacts.bulk.send.ac10': [...TOOLS, 'approvals.get', 'approvals.list'],
};

export default {
  'contacts.bulk.send.ac4': async ({ h, expect }) => {
    const set = await tagSet(h, expect, 200, 'bulk-send-200');
    const app = await appIn(h, expect, ['contacts.view', 'contacts.edit', 'conversations.view', 'conversations.send', 'sensitive.bulk-send'], ['contacts.view', 'contacts.edit', 'conversations.view', 'conversations.send']);
    const sentBefore = h.fakes.sms.sent.length;
    const outcome = await call(app.driver, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: { type: 'send', channel: 'sms', body: 'Our spring sale starts today.' } });
    forbidden(expect, outcome, 'an App without the bulk send scope texting 200 Contacts through REST');
    const message = outcome.ok ? '' : outcome.error.message;
    expect.ok(/bulk/i.test(message) && /send/i.test(message), `the refusal names the missing scope: ${message}`);
    await h.dispatch?.settle();
    expect.equal(h.fakes.sms.sent.length, sentBefore, 'nothing is sent');
  },
  'contacts.bulk.send.ac1': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const quiet = set.ids.slice(0, 3);
    for (const id of quiet) await done(expect, rest(h, 'Sam'), C.DndSet, { id, channels: ['sms'], on: true }, 'DND on SMS');
    const mark = h.fakes.sms.sent.length;
    const sam = rest(h, 'Sam');
    const started = await done(expect, sam, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: SEND }, 'sending an SMS to the selection');
    const job = await waitJob(expect, sam, started.id);
    await untilTexts(h, mark, set.phones, 197, '197 SMS at the fake provider');
    expect.equal(sentCount(h, mark, set.phones), 197, '197 SMS reach the fake SMS provider');
    const skipped = (job.results ?? []).filter((r) => r.outcome === 'skipped');
    expect.equal(skipped.map((r) => r.recordId).sort(), [...quiet].sort(), 'the 3 with DND are skipped');
    for (const r of skipped) mentions(expect, r.reason ?? '', ['DND'], 'each with the DND reason');
  },
  'contacts.bulk.send.ac2': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    await withRole(h, 'Kim', { rights: contactRights(['send'], 'conversations') }, async () => {
      forbidden(expect, await call(rest(h, 'Kim'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: SEND }), 'sending an SMS to the selection');
    });
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent');
  },
  'contacts.bulk.send.ac3': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const input = { kind: 'contact', selection: { filter: set.filter }, action: SEND } as const;
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, input), 'the assistant sends an SMS to all matching');
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent before approval');
    const late = await recipients(h, expect, 5, { tag: set.tag });
    await approve(h, expect, approvalId);
    const started = expect.done<{ id: string }>(await call(assistant, R.BulkStart, input, { approvalId }), 'the assistant calls again with the approval');
    await waitJob(expect, assistant, started.id);
    await untilTexts(h, mark, set.phones, 200, '200 SMS at the fake provider');
    expect.equal(sentCount(h, mark, set.phones), 200, 'exactly the 200 named in the approval are messaged');
    expect.equal(sentCount(h, mark, late.phones), 0, 'the 5 that matched later are not');
  },
  'contacts.bulk.send.ac5': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200);
    const mark = h.fakes.sms.sent.length;
    const s = await standIn(h);
    try {
      for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
      await s.set(code.wallet(s.accountId), 0n);
    } finally {
      await s.close();
    }
    try {
      const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: SEND }, 'texting 200 Contacts');
      const waiting = await untilJob(h, expect, rest(h, 'Sam'), job.id, (j) => j.status === 'waiting' || settled(j), 'the send stopping for money');
      expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent');
      expect.equal(waiting.status, 'waiting', 'the send waits for money rather than failing');
      const items = (await done(expect, as(h, OWNER, null), P.NeedsAttentionList, { wholeAccount: true }, "reading Harbor's Needs attention")).items;
      const item = items.find((i) => /wallet/i.test(`${i.title} ${i.detail}`) && /empty|fund|top/i.test(`${i.title} ${i.detail}`));
      expect.ok(item !== undefined, `Needs attention says the Wallet is empty: ${JSON.stringify(items.map((i) => i.title))}`);
      expect.ok(item !== undefined && (item.fix.tool !== null || item.fix.url !== null), 'with a way to fund it');
    } finally {
      await fundHarbor(h);
    }
  },
  'contacts.bulk.send.ac6': async ({ h, expect }) => {
    const set = await recipients(h, expect, 40);
    const sam = rest(h, 'Sam');
    const list = await done(expect, sam, R.SmartListSave, { name: `Webinar leads ${set.tag.slice(-6)}`, filter: set.filter }, "saving Sam's smart list");
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { smartListId: list.id }, action: SEND }, 'sending an SMS to the smart list');
    await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'each of the 40 gets exactly one SMS');
    const from = new Set(h.fakes.sms.sent.slice(mark).filter((m) => set.phones.includes(m.to)).map((m) => m.from));
    expect.equal([...from], [numberOf('Acme main number')], 'from Acme main number');
  },
  'contacts.bulk.send.ac7': async ({ h, expect }) => {
    const set = await recipients(h, expect, 300);
    const sam = rest(h, 'Sam');
    const list = await done(expect, sam, R.SmartListSave, { name: `Spring list ${set.tag.slice(-6)}`, filter: set.filter }, "saving Sam's smart list");
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { smartListId: list.id }, action: SEND, batch: { size: 100, everyMinutes: 60 } }, 'texting the smart list in batches of 100 an hour');
    await untilTexts(h, mark, set.phones, 100, 'the first batch');
    const newcomers = await recipients(h, expect, 10, { tag: set.tag });
    const reached = textsTo(h, mark, set.phones);
    const gone = set.ids.find((_, i) => !reached.has(set.phones[i] ?? ''));
    if (gone === undefined) throw new Error('every recipient was reached by the first batch');
    const gonePhone = set.phones[set.ids.indexOf(gone)] ?? '';
    await done(expect, rest(h, OWNER), C.ContactDelete, { id: gone }, 'deleting one recipient');
    await later(h, HOUR);
    await later(h, HOUR);
    const finished = await untilJob(h, expect, sam, job.id, settled, 'the send finishing');
    expect.equal(sentCount(h, mark, newcomers.phones), 0, 'the 10 newcomers get nothing');
    expect.equal(sentCount(h, mark, [gonePhone]), 0, 'the deleted one gets nothing');
    exactlyOnce(expect, h, mark, set.phones.filter((p) => p !== gonePhone), 'the other 299 fixed at the start get one each');
    expect.equal(finished.total, 300, 'the recipients are the 300 fixed at the start');
    const skipped = outcomes(finished, 'skipped');
    expect.ok(skipped.has(gone), 'the deleted one is skipped');
    mentions(expect, skipped.get(gone) ?? '', ['deleted'], 'as deleted');
  },
  'contacts.bulk.send.ac8': async ({ h, expect }) => {
    const set = await recipients(h, expect, 200, { noCity: 1 });
    const mark = h.fakes.sms.sent.length;
    const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action: sms('Hi {{contact.first_name}}, our {{contact.city|nearest}} store opens at 9') }, 'sending the merged SMS');
    await untilJob(h, expect, rest(h, 'Sam'), job.id, settled, 'the send finishing');
    const texts = h.fakes.sms.sent.slice(mark);
    const wrong: string[] = [];
    for (const [i, phone] of set.phones.entries()) {
      const want = `Hi ${set.firstNames[i] ?? ''}, our ${set.cities[i] ?? 'nearest'} store opens at 9`;
      const body = texts.find((m) => m.to === phone)?.body ?? 'nothing sent';
      if (!body.includes(want)) wrong.push(`${phone}: '${body}' lacks '${want}'`);
    }
    expect.equal(wrong.slice(0, 3), [], "each SMS greets its own Contact and names their city, and the one with no city reads 'our nearest store'");
  },
  'contacts.bulk.send.ac9': async ({ h, expect }) => {
    const set = await recipients(h, expect, 20);
    const mark = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const started = expect.done<{ id: string }>(await call(assistant, R.BulkStart, { kind: 'contact', selection: { ids: set.ids }, action: SEND }), 'the assistant texts 20 Contacts without approval');
    await untilJob(h, expect, assistant, started.id, settled, 'the send finishing');
    exactlyOnce(expect, h, mark, set.phones, 'each of the 20 gets one SMS');
  },
  'contacts.bulk.send.ac10': async ({ h, expect }) => {
    const set = await recipients(h, expect, 21);
    const mark = h.fakes.sms.sent.length;
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const approvalId = approvalOf(expect, await call(assistant, R.BulkStart, { kind: 'contact', selection: { ids: set.ids }, action: SEND }), 'the assistant texts 21 Contacts');
    const waiting = (await done(expect, as(h, ADMIN), P.ApprovalList, { status: 'waiting' }, 'reading the Approvals list')).approvals.find((a) => a.id === approvalId);
    expect.ok(waiting !== undefined, 'the send waits in the Approvals list');
    expect.equal(waiting?.count, 21, 'naming 21 recipients');
    await later(h, HOUR);
    expect.equal(sentCount(h, mark, set.phones), 0, 'nothing is sent until someone approves');
  },
} satisfies Bindings;
