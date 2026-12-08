// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ACME_OWNER,
  BIRCH_ADMIN,
  DAY,
  M,
  SAM,
  after,
  asLacking,
  assistantOf,
  calendar,
  call,
  done,
  draft,
  entries,
  lastEntry,
  mentions,
  nextWeek,
  nextWeekPeriod,
  page,
  pass,
  postOf,
  refused,
  rest,
  undoLast,
} from './helpers.ts';

import { adAccount, draftAd } from './ads-support.ts';
import { SEND_TOOLS, audience, campaign, campaignSender } from './email-sends.ts';

const BASE = ['social-accounts.connect', 'social.posts.create', 'social.posts.schedule'];

export const uses: BindingFile['uses'] = {
  'marketing.calendar.view.ac1': BASE,
  'marketing.calendar.view.ac2': [...BASE, ...SEND_TOOLS, 'email-campaigns.create', 'ad-accounts.connect', 'ads.create'],
  'marketing.calendar.view.ac3': BASE,
  'marketing.calendar.view.ac4': [...BASE, 'social.posts.publish', 'social.posts.get'],
  'marketing.calendar.view.ac5': [...BASE, 'campaigns.approval.request', 'campaigns.approval.decide'],
  'marketing.calendar.view.ac6': [...BASE, 'activity-log.undo', 'social.posts.get'],
  'marketing.calendar.view.ac7': [...BASE, 'campaigns.get'],
  'marketing.calendar.view.ac8': BASE,
};

export default {
  'marketing.calendar.view.ac1': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const monday = await draft(h, expect, { accountIds: [account.id], text: 'Monday draft.', scheduledAt: nextWeek(h, 1) });
    const wednesday = await draft(h, expect, { accountIds: [account.id], text: 'Wednesday post.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: wednesday.id, at: nextWeek(h, 3) }, 'scheduling the Wednesday post');
    const week = await calendar(h, expect, { ...nextWeekPeriod(h), accountId: account.id });
    const shown = week.campaigns.map((c) => [c.id, c.at.slice(0, 10), c.status]);
    expect.equal(shown, [[monday.id, nextWeek(h, 1).slice(0, 10), 'draft'], [wednesday.id, nextWeek(h, 3).slice(0, 10), 'scheduled']], 'both posts show on their days with their status');
    expect.ok(week.timeZone.length > 0, 'the calendar names the time zone it shows times in');
    const list = await calendar(h, expect, { ...nextWeekPeriod(h), accountId: account.id, types: ['social'] });
    expect.equal(list.campaigns.map((c) => c.id), [monday.id, wednesday.id], 'the list with the type filter holds the same two');
  },

  'marketing.calendar.view.ac2': async ({ h, expect }) => {
    await campaignSender(h, expect);
    const { account } = await page(h, expect);
    const thursday = nextWeek(h, 4, 10);
    const post = await draft(h, expect, { accountIds: [account.id], text: 'Thursday post.', scheduledAt: thursday });
    const to = await audience(h, expect, 1);
    const email = await campaign(h, expect, to, { name: `Thursday news ${Date.now().toString(36)}`, scheduledAt: nextWeek(h, 4, 11) });
    const ads = await adAccount(h, expect);
    const ad = await draftAd(h, expect, ads.account.id, { startsAt: nextWeek(h, 4, 12), endsAt: nextWeek(h, 4, 23) });
    const day = thursday.slice(0, 10);
    const week = await calendar(h, expect, { ...nextWeekPeriod(h), limit: 500 });
    for (const [id, type] of [[post.id, 'social'], [email.id, 'email'], [ad.id, 'ad']] as const) {
      const item = week.campaigns.find((c) => c.id === id);
      expect.ok(item !== undefined, `the ${type} Campaign is on next week's calendar (${JSON.stringify(week.campaigns.map((c) => [c.type, c.at]))})`);
      expect.equal([item?.at.slice(0, 10), item?.type, item?.status], [day, type, 'draft'], `on Thursday, labelled ${type}`);
    }
  },

  'marketing.calendar.view.ac3': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Scheduled for next week.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: nextWeek(h, 2) }, 'scheduling it');
    await asLacking(h, 'marketing', ['view'], async (d) => refused(expect, await call(d, M.CampaignList, nextWeekPeriod(h)), 'forbidden', 'opening the calendar'));
  },

  'marketing.calendar.view.ac4': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Published yesterday.' });
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    await pass(h, DAY);
    const before = await postOf(h, expect, p.id);
    expect.equal(before.status, 'published', 'the post went out yesterday');
    const message = refused(expect, await call(rest(h, SAM), M.CampaignReschedule, { id: p.id, scheduledAt: after(h, DAY) }), 'invalid_input', 'moving it to tomorrow', 'id');
    mentions(expect, message, ['cannot be moved'], 'a sent Campaign cannot be moved');
    const after2 = await postOf(h, expect, p.id);
    expect.equal([after2.status, after2.scheduledAt], [before.status, before.scheduledAt], 'nothing changes');
  },

  'marketing.calendar.view.ac5': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const monday = nextWeek(h, 1, 9);
    const tuesday = nextWeek(h, 2, 9);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'An approved Monday post.', scheduledAt: monday });
    await done(expect, rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [h.world.user(ACME_OWNER).id] }, 'sending it for approval');
    const decided = await done(expect, rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'approve' }, "Acme's Owner approving it");
    expect.equal([decided.campaignStatus, decided.scheduledAt], ['scheduled', monday], 'it is scheduled for Monday at 09:00');
    const moved = await done(expect, rest(h, SAM), M.CampaignReschedule, { id: p.id, scheduledAt: tuesday }, 'moving it to Tuesday at 09:00 by its time');
    expect.equal([moved.scheduledAt, moved.status, moved.approval], [tuesday, 'scheduled', 'approved'], 'it is scheduled for Tuesday at 09:00 and still approved');
    const last = await lastEntry(h, p.id);
    expect.ok(last.principalKind === 'user' && last.principalId === h.world.user(SAM).id && JSON.stringify(last.lines).includes(tuesday.slice(0, 13)), 'the Activity log records the move');
  },

  'marketing.calendar.view.ac6': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const monday = nextWeek(h, 1, 9);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'A draft to move.', scheduledAt: monday });
    await done(expect, rest(h, SAM), M.CampaignReschedule, { id: p.id, scheduledAt: nextWeek(h, 2, 9) }, 'moving it to Tuesday');
    const before = (await entries(h, p.id)).length;
    await undoLast(h, expect, rest(h, SAM), p.id, 'undoing the move');
    expect.equal((await postOf(h, expect, p.id)).scheduledAt, monday, 'the post is back on Monday');
    expect.equal((await entries(h, p.id)).length, before + 1, 'both changes stay in the Activity log');
  },

  'marketing.calendar.view.ac7': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Acme only.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: nextWeek(h, 4) }, 'scheduling it');
    const birch = await calendar(h, expect, nextWeekPeriod(h), BIRCH_ADMIN, 'Birch');
    expect.ok(!birch.campaigns.some((c) => c.id === p.id), "Birch's calendar holds none of Acme's Campaigns");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.CampaignGet, { id: p.id }), 'not_found', "Birch's Admin fetching Acme's post by id");
  },

  'marketing.calendar.view.ac8': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const one = await draft(h, expect, { accountIds: [account.id], text: 'First of the week.', scheduledAt: nextWeek(h, 1, 10) });
    const two = await draft(h, expect, { accountIds: [account.id], text: 'Second of the week.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: two.id, at: nextWeek(h, 5, 10) }, 'scheduling the second');
    const marks = [(await entries(h, one.id)).length, (await entries(h, two.id)).length];
    const listed = await done(expect, assistantOf(h).driver, M.CampaignList, { ...nextWeekPeriod(h), accountId: account.id }, "the assistant listing next week's Campaigns");
    expect.equal(listed.campaigns.map((c) => [c.id, c.type, c.status, c.at]), [[one.id, 'social', 'draft', nextWeek(h, 1, 10)], [two.id, 'social', 'scheduled', nextWeek(h, 5, 10)]], 'it gets the same two, each with type, status and time');
    expect.equal([(await entries(h, one.id)).length, (await entries(h, two.id)).length], marks, 'nothing changes');
  },
} satisfies Bindings;

