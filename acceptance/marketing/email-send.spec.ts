// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { unsubscribeToken } from '../_support/email.ts';
import { unsubscribed } from '../contacts/sends.ts';
import { fake } from '../_support/fakes.ts';
import { about, attention } from '../_support/platform.ts';
import { ADMIN, OWNER, approvalOf, approve, mentions, R } from '../_support/steps.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import { APP_TOOLS, appIn } from '../records/principals.ts';
import * as C from '../contracts/contacts.ts';
import { BIRCH_ADMIN, M, P, SAM, asLacking, call, done, refused, rest } from './helpers.ts';
import {
  HOUR,
  MINUTE,
  SENT_TOOLS,
  type Audience,
  audience,
  campaign,
  campaignNow,
  delivered,
  jobIdOf,
  jobOf,
  later,
  mailsTo,
  onceEach,
  opened,
  sentNow,
  settled,
  untilJob,
  untilMails,
} from './email-sends.ts';

const shared = new WeakMap<Harness, Audience>();

async function hundredFifty(h: Harness, expect: Expect): Promise<Audience> {
  const known = shared.get(h);
  if (known) return known;
  const made = await audience(h, expect, 150);
  shared.set(h, made);
  return made;
}

async function nothingSent(h: Harness, expect: Expect, mark: number, to: Audience, id: string): Promise<void> {
  await h.engine?.settle();
  await later(h, MINUTE);
  expect.equal(mailsTo(h, mark, to).length, 0, 'nothing is sent');
  const c = await campaignNow(expect, rest(h, SAM), id);
  expect.equal(c.status, 'draft', `the Campaign is still a draft (${c.status})`);
}

export const uses: BindingFile['uses'] = {
  'marketing.email-campaign.send.ac1': [...SENT_TOOLS, 'contacts.dnd.set'],
  'marketing.email-campaign.send.ac2': SENT_TOOLS,
  'marketing.email-campaign.send.ac3': [...SENT_TOOLS, 'needs-attention.list'],
  'marketing.email-campaign.send.ac4': [...SENT_TOOLS, 'approvals.get', 'approvals.decide'],
  'marketing.email-campaign.send.ac5': SENT_TOOLS,
  'marketing.email-campaign.send.ac6': [...SENT_TOOLS, 'consent.withdraw'],
  'marketing.email-campaign.send.ac7': SENT_TOOLS,
  'marketing.email-campaign.send.ac8': SENT_TOOLS,
  'marketing.email-campaign.send.ac9': [...SENT_TOOLS, 'email.events.receive'],
  'marketing.email-campaign.send.ac10': [...SENT_TOOLS, 'tracking.set'],
  'marketing.email-campaign.send.ac11': [...SENT_TOOLS, ...APP_TOOLS],
  'marketing.email-campaign.send.ac12': SENT_TOOLS,
};

export default {
  'marketing.email-campaign.send.ac1': async ({ h, expect }) => {
    const to = await audience(h, expect, 150);
    const dnd = to.ids.slice(0, 3);
    for (const id of dnd) await done(expect, rest(h, ADMIN), C.DndSet, { id, channels: ['email'], on: true }, 'turning email DND on');
    const draft = await campaign(h, expect, to);
    const { sent, mails } = await sentNow(h, expect, draft.id, to);
    expect.equal(mails.length, 147, '147 emails reach the fake email provider');
    const twice = onceEach(h, 0, to.emails.slice(3)).twice;
    expect.equal(twice, [], 'one each');
    for (const m of mails) unsubscribeToken(expect, m);
    expect.equal(to.emails.slice(0, 3).flatMap((a) => mails.filter((m) => m.to.includes(a))).length, 0, 'none to the 3 with DND on');
    const job = await jobOf(expect, rest(h, SAM), jobIdOf(expect, sent));
    const skipped = new Map((job.results ?? []).filter((r) => r.outcome === 'skipped').map((r) => [r.recordId, r.reason ?? '']));
    expect.equal(skipped.size, 3, 'the 3 are skipped');
    for (const id of dnd) expect.ok(/dnd|do not disturb/i.test(skipped.get(id) ?? ''), `with the DND reason (${skipped.get(id) ?? 'none'})`);
  },

  'marketing.email-campaign.send.ac2': async ({ h, expect }) => {
    const to = await hundredFifty(h, expect);
    const draft = await campaign(h, expect, to);
    const mark = fake(h, 'email').sent.length;
    await asLacking(h, 'marketing', ['send'], async (d) => refused(expect, await call(d, M.EmailCampaignSchedule, { id: draft.id }), 'forbidden', 'sending the Campaign'));
    await nothingSent(h, expect, mark, to, draft.id);
  },

  'marketing.email-campaign.send.ac3': async ({ h, expect }) => {
    const to = await hundredFifty(h, expect);
    const draft = await campaign(h, expect, to);
    const mark = fake(h, 'email').sent.length;
    await withEmptyWallet(h, async () => {
      const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id }, 'sending the Campaign while the Wallet is empty');
      try {
        const job = await untilJob(h, expect, jobIdOf(expect, sent), (j) => j.status === 'waiting' || settled(j), 'the send stopping for money');
        expect.equal(mailsTo(h, mark, to).length, 0, 'nothing is sent');
        expect.equal(job.waitingFor?.kind, 'wallet', `the send waits for money in the Wallet (${JSON.stringify(job.waitingFor)})`);
        const items = about(await attention(h, expect, OWNER, null, true), ['wallet']).filter((i) => /empty|fund|top|cover/i.test(`${i.title} ${i.detail}`));
        const seen = JSON.stringify(items.map((i) => ({ title: i.title, detail: i.detail, fix: i.fix })));
        expect.ok(items.length > 0, `Needs attention says the Wallet is empty (${seen})`);
        expect.ok(items.some((i) => /fund|top|add/i.test(`${i.fix.label} ${i.detail}`)), `with a way to fund it (${seen})`);
      } finally {
        await done(expect, rest(h, SAM), M.EmailCampaignCancel, { id: draft.id }, 'cancelling the waiting send');
      }
    });
  },

  'marketing.email-campaign.send.ac4': async ({ h, expect }) => {
    const to = await audience(h, expect, 150);
    const draft = await campaign(h, expect, to);
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const mark = fake(h, 'email').sent.length;
    const approvalId = approvalOf(expect, await call(assistant, M.EmailCampaignSchedule, { id: draft.id }), 'the assistant sending the Campaign');
    const asked = await done(expect, rest(h, ADMIN), R.ApprovalGet, { id: approvalId }, 'reading the approval');
    expect.equal(asked.status, 'waiting', 'it waits for a person');
    const late = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Late', email: `late.${to.tag}@example.com`, tags: [to.tag] }, 'a Contact joining the audience after the ask');
    await later(h, MINUTE);
    expect.equal(mailsTo(h, mark, to).length, 0, 'nothing is sent until a person approves');
    await approve(h, expect, approvalId);
    const sent = expect.done<{ sends: { jobId: string }[] }>(await call(assistant, M.EmailCampaignSchedule, { id: draft.id }, { approvalId }), 'the approved send');
    const job = sent.sends[0]?.jobId ?? '';
    await untilJob(h, expect, job, settled, 'the send finishing', assistant);
    const { missing, twice } = onceEach(h, mark, to.emails);
    expect.equal({ missing: missing.length, twice: twice.length }, { missing: 0, twice: 0 }, 'exactly the 150 named are emailed, once each');
    expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(`late.${to.tag}@example.com`)).length, 0, `and not ${late.id}, who joined after the ask`);
  },

  'marketing.email-campaign.send.ac5': async ({ h, expect }) => {
    const to = await audience(h, expect, 150);
    const draft = await campaign(h, expect, to);
    const mark = fake(h, 'email').sent.length;
    const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, batch: { size: 50, everyMinutes: 60 } }, 'sending it in batches of 50 every hour');
    await untilMails(h, mark, to, 50, 'the first batch');
    await later(h, 30 * MINUTE);
    expect.equal(mailsTo(h, mark, to).length, 50, 'the first batch of 50 goes');
    await later(h, 30 * MINUTE + MINUTE);
    await untilMails(h, mark, to, 100, 'the second batch');
    await later(h, 30 * MINUTE);
    expect.equal(mailsTo(h, mark, to).length, 100, 'the second batch of 50 goes an hour later');
    await later(h, 30 * MINUTE + MINUTE);
    await untilJob(h, expect, jobIdOf(expect, sent), settled, 'the third batch');
    const { missing, twice } = onceEach(h, mark, to.emails);
    expect.equal({ all: mailsTo(h, mark, to).length, missing: missing.length, twice: twice.length }, { all: 150, missing: 0, twice: 0 }, 'and the third an hour after that, each Contact once');
  },

  'marketing.email-campaign.send.ac6': async ({ h, expect }) => {
    const to = await audience(h, expect, 30);
    const draft = await campaign(h, expect, to);
    const mark = fake(h, 'email').sent.length;
    const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, batch: { size: 10, everyMinutes: 60 } }, 'sending it in three batches of 10 an hour apart');
    await untilMails(h, mark, to, 10, 'the first batch');
    await later(h, MINUTE);
    const index = to.emails.findIndex((a) => fake(h, 'email').sent.slice(mark).every((m) => !m.to.includes(a)));
    const ada = to.emails[index] ?? '';
    await unsubscribed(h, expect, ada);
    await later(h, HOUR);
    await later(h, HOUR + MINUTE);
    const job = await untilJob(h, expect, jobIdOf(expect, sent), settled, 'the other two batches');
    expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(ada)).length, 0, 'Ada gets no email of the Campaign');
    const result = (job.results ?? []).find((r) => r.recordId === to.ids[index]);
    expect.equal(result?.outcome, 'skipped', `she is skipped (${JSON.stringify(result)})`);
    mentions(expect, result?.reason ?? '', ['unsubscribe'], 'with the unsubscribe reason');
    expect.equal(mailsTo(h, mark, to).length, 29, 'the other 29 get it');
  },

  'marketing.email-campaign.send.ac7': async ({ h, expect }) => {
    const to = await audience(h, expect, 150);
    const draft = await campaign(h, expect, to);
    const mark = fake(h, 'email').sent.length;
    const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, batch: { size: 50, everyMinutes: 60 } }, 'sending it in batches of 50 every hour');
    await untilMails(h, mark, to, 50, 'the first batch');
    const cancelled = await done(expect, rest(h, SAM), M.EmailCampaignCancel, { id: draft.id }, 'cancelling the Campaign');
    await later(h, HOUR + MINUTE);
    await later(h, HOUR + MINUTE);
    expect.equal(mailsTo(h, mark, to).length, 50, 'no more emails go, and the 50 sent stay sent');
    expect.equal(cancelled.status, 'cancelled', 'the Campaign shows as cancelled');
    expect.equal((await campaignNow(expect, rest(h, SAM), draft.id)).status, 'cancelled', 'and stays so');
    expect.equal((await jobOf(expect, rest(h, SAM), jobIdOf(expect, sent))).status, 'cancelled', 'its send is cancelled');
  },

  'marketing.email-campaign.send.ac8': async ({ h, expect }) => {
    const to = await audience(h, expect, 20);
    const draft = await campaign(h, expect, to);
    const mark = fake(h, 'email').sent.length;
    const sent = await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, batch: { size: 10, everyMinutes: 60 } }, 'sending it in batches of 10');
    await untilMails(h, mark, to, 5, 'half the first batch');
    h.fakes.email.behaveNext('crash-after-accept');
    await untilMails(h, mark, to, 10, 'the rest of the first batch, the worker dying after the provider takes one');
    await later(h, 5 * MINUTE);
    await later(h, HOUR);
    await untilJob(h, expect, jobIdOf(expect, sent), settled, 'the send finishing');
    const { missing, twice } = onceEach(h, mark, to.emails);
    expect.equal({ missing: missing.length, twice }, { missing: 0, twice: [] }, 'no Contact gets the email twice');
  },

  'marketing.email-campaign.send.ac9': async ({ h, expect }) => {
    const to = await audience(h, expect, 147);
    const draft = await campaign(h, expect, to);
    const { mails } = await sentNow(h, expect, draft.id, to);
    expect.equal(mails.length, 147, 'the Campaign reaches its 147');
    await delivered(h, mails);
    const openers = mails.slice(0, 40);
    await opened(h, openers);
    await later(h, 3 * 24 * HOUR);
    const mark = fake(h, 'email').sent.length;
    const resent = await done(expect, rest(h, SAM), M.EmailCampaignResend, { id: draft.id, subject: 'In case you missed our spring news' }, 'resending it with a new subject to those who did not open');
    await untilJob(h, expect, jobIdOf(expect, resent, 1), settled, 'the resend finishing');
    const again = mailsTo(h, mark, to);
    expect.equal(again.length, 107, '107 emails go');
    const openerAddresses = new Set(openers.flatMap((m) => m.to));
    expect.equal(again.filter((m) => m.to.some((a) => openerAddresses.has(a))).length, 0, 'none of them to the 40 who opened');
    expect.ok(again.every((m) => m.subject === 'In case you missed our spring news'), 'with the new subject');
  },

  'marketing.email-campaign.send.ac10': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = await done(expect, admin, P.TrackingSet, {}, 'reading the tracking settings');
    await done(expect, admin, P.TrackingSet, { opens: false }, 'open tracking off');
    try {
      const to = await audience(h, expect, 3);
      const draft = await campaign(h, expect, to);
      const { mails } = await sentNow(h, expect, draft.id, to);
      await delivered(h, mails);
      const mark = fake(h, 'email').sent.length;
      const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignResend, { id: draft.id }), 'invalid_input', 'resending it to those who did not open');
      mentions(expect, message, ['not tracked'], 'saying opens were not tracked');
      await later(h, MINUTE);
      expect.equal(mailsTo(h, mark, to).length, 0, 'nothing is sent');
    } finally {
      await done(expect, admin, P.TrackingSet, { opens: before.opens }, 'open tracking as it was, for later steps');
    }
  },

  'marketing.email-campaign.send.ac11': async ({ h, expect }) => {
    const to = await hundredFifty(h, expect);
    const draft = await campaign(h, expect, to);
    const scopes = ['marketing.view', 'marketing.send', 'contacts.view', 'conversations.view', 'conversations.send', 'email.view'];
    const app = await appIn(h, expect, [...scopes, 'sensitive.bulk-send'], scopes);
    const mark = fake(h, 'email').sent.length;
    const outcome = await call(app.driver, M.EmailCampaignSchedule, { id: draft.id });
    refused(expect, outcome, 'forbidden', 'the App sending the Campaign through REST');
    const message = outcome.ok ? '' : outcome.error.message;
    expect.ok(/bulk/i.test(message) && /send/i.test(message), `the refusal names the missing scope: ${message}`);
    await nothingSent(h, expect, mark, to, draft.id);
  },

  'marketing.email-campaign.send.ac12': async ({ h, expect }) => {
    const to = await hundredFifty(h, expect);
    const draft = await campaign(h, expect, to);
    const at = new Date(h.clock.now() + 2 * 24 * HOUR).toISOString();
    await done(expect, rest(h, SAM), M.EmailCampaignSchedule, { id: draft.id, at }, 'scheduling it for the day after tomorrow');
    try {
      refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.EmailCampaignCancel, { id: draft.id }), 'not_found', "Birch's Admin cancelling it by id");
      expect.equal((await campaignNow(expect, rest(h, SAM), draft.id)).status, 'scheduled', 'the Campaign stays scheduled');
    } finally {
      await done(expect, rest(h, SAM), M.EmailCampaignCancel, { id: draft.id }, 'cancelling it, so a later clock move sends nothing');
    }
  },
} satisfies Bindings;
