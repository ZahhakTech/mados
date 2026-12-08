// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, R, approvalOf, approve, entries, poll } from '../_support/steps.ts';
import * as C from '../contracts/contacts.ts';
import { BIRCH_ADMIN, M, P, SAM, asLacking, call, done, mentions, refused, rest } from './helpers.ts';
import { DAY, HOUR, MENU, MINUTE, SENT_TOOLS, SPRING, audience, campaign, clicked, delivered, later, opened, resultsWhen, sentNow } from './email-sends.ts';

export const uses: BindingFile['uses'] = {
  'marketing.email-campaign.results.ac1': [...SENT_TOOLS, 'email.events.receive'],
  'marketing.email-campaign.results.ac2': SENT_TOOLS,
  'marketing.email-campaign.results.ac3': SENT_TOOLS,
  'marketing.email-campaign.results.ac4': [...SENT_TOOLS, 'email.events.receive'],
  'marketing.email-campaign.results.ac5': [...SENT_TOOLS, 'email.events.receive', 'tracking.set'],
  'marketing.email-campaign.results.ac6': [...SENT_TOOLS, 'email.events.receive', 'records.bulk.start'],
  'marketing.email-campaign.results.ac7': [...SENT_TOOLS, 'email.events.receive', 'retention.get', 'retention.set'],
  'marketing.email-campaign.results.ac8': [...SENT_TOOLS, 'email.events.receive', 'contacts.export.start', 'approvals.get', 'approvals.decide'],
  'marketing.email-campaign.results.ac9': SENT_TOOLS,
};


export default {
  'marketing.email-campaign.results.ac1': async ({ h, expect }) => {
    const to = await audience(h, expect, 147);
    const draft = await campaign(h, expect, to);
    const { mails } = await sentNow(h, expect, draft.id, to);
    await delivered(h, mails);
    await opened(h, mails.slice(0, 30));
    await clicked(h, mails.slice(0, 7), SPRING);
    await clicked(h, mails.slice(7, 10), MENU);
    const r = await resultsWhen(h, expect, draft.id, (x) => x.delivered.count === 147 && x.opened.count === 30 && x.clicked.count === 10, 'the results to count 147 delivered, 30 opened and 10 clicked');
    expect.equal([r.delivered.count, r.opened.count, r.clicked.count], [147, 30, 10], 'they show 147 delivered, 30 opened and 10 clicked');
    const link = (url: string) => r.links.find((l) => l.url === url)?.clicks;
    expect.equal([link(SPRING), link(MENU)], [7, 3], `with each link's clicks (${JSON.stringify(r.links)})`);
  },

  'marketing.email-campaign.results.ac2': async ({ h, expect }) => {
    const to = await audience(h, expect, 2);
    const draft = await campaign(h, expect, to);
    await sentNow(h, expect, draft.id, to);
    await asLacking(h, 'marketing', ['view'], async (d) => refused(expect, await call(d, M.EmailCampaignResults, { id: draft.id }), 'forbidden', "opening the Campaign's results"));
  },

  'marketing.email-campaign.results.ac3': async ({ h, expect }) => {
    const to = await audience(h, expect, 2);
    const draft = await campaign(h, expect, to);
    const { mails } = await sentNow(h, expect, draft.id, to);
    await delivered(h, mails);
    await clicked(h, mails.slice(0, 1), SPRING);
    const other = 'https://acme.example/not-in-this-email';
    const message = refused(expect, await call(rest(h, SAM), M.EmailCampaignResultContacts, { id: draft.id, event: 'clicked', url: other }), 'invalid_input', 'asking for the clicks of a link the Campaign does not contain', 'url');
    mentions(expect, message, [other], 'the error names the link');
  },

  'marketing.email-campaign.results.ac4': async ({ h, expect }) => {
    const to = await audience(h, expect, 3);
    const draft = await campaign(h, expect, to);
    const { mails } = await sentNow(h, expect, draft.id, to);
    const [first] = mails;
    if (!first) throw new Error('the Campaign made no email');
    for (const m of mails) await fake(h, 'email').report(m.id, 'delivered');
    await fake(h, 'email').report(first.id, 'clicked', { url: SPRING, scanner: true });
    const r = await resultsWhen(h, expect, draft.id, (x) => x.machineClicks === 1 && x.delivered.count === 3, "the scanner's click to count");
    expect.equal(r.machineClicks, 1, 'the click counts as a machine click');
    expect.equal([r.clicked.count, r.clicked.rate], [0, 0], 'and not in the click rate');
    expect.equal(r.links.find((l) => l.url === SPRING)?.clicks ?? 0, 0, "nor in the link's clicks");
  },

  'marketing.email-campaign.results.ac5': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = await done(expect, admin, P.TrackingSet, {}, 'reading the tracking settings');
    await done(expect, admin, P.TrackingSet, { opens: false }, 'open tracking off');
    try {
      const to = await audience(h, expect, 3);
      const draft = await campaign(h, expect, to);
      const { mails } = await sentNow(h, expect, draft.id, to);
      await delivered(h, mails);
      const r = await resultsWhen(h, expect, draft.id, (x) => x.delivered.count === 3, 'the deliveries to count');
      expect.equal(r.openTracking, false, 'opens were not tracked');
      expect.equal([r.opened.count, r.opened.rate], [null, null], 'opens show as not tracked, not as zero');
    } finally {
      await done(expect, admin, P.TrackingSet, { opens: before.opens }, 'open tracking as it was, for later steps');
    }
  },

  'marketing.email-campaign.results.ac6': async ({ h, expect }) => {
    const to = await audience(h, expect, 14);
    const draft = await campaign(h, expect, to);
    const { mails } = await sentNow(h, expect, draft.id, to);
    await delivered(h, mails);
    await clicked(h, mails.slice(0, 10), SPRING);
    await resultsWhen(h, expect, draft.id, (x) => x.clicked.count === 10, 'the 10 clicks to count');
    const clickers = (await done(expect, rest(h, SAM), M.EmailCampaignResultContacts, { id: draft.id, event: 'clicked' }, 'listing the Contacts who clicked')).contactIds;
    expect.equal(clickers.length, 10, 'the 10 who clicked are listed');
    const job = await done(expect, rest(h, SAM), R.BulkStart, { kind: 'contact', selection: { ids: clickers }, action: { type: 'tags.add', tags: ['clicked-spring'] } }, "tagging the clickers 'clicked-spring'");
    await poll(async () => {
      await h.engine?.settle();
      const now = await done(expect, rest(h, SAM), R.BulkGet, { id: job.id }, 'reading the tagging');
      return now.status === 'finished' ? now : null;
    }, 'the tagging finishing');
    for (const id of clickers) {
      const c = await done(expect, rest(h, SAM), C.ContactGet, { id }, 'reading a clicker');
      expect.ok(c.tags.some((t) => t.name === 'clicked-spring'), `${id} has the tag`);
    }
    const log = (await entries(h, clickers)).filter((e) => JSON.stringify(e.lines).includes('clicked-spring'));
    expect.equal(new Set(log.map((e) => e.id)).size, 1, 'the 10 get the tag in one Activity log entry');
  },

  'marketing.email-campaign.results.ac7': async ({ h, expect }) => {
    const admin = rest(h, ADMIN);
    const before = (await done(expect, admin, P.RetentionGet, {}, 'reading retention')).settings.find((s) => s.kind === 'message-events');
    await done(expect, admin, P.RetentionSet, { kind: 'message-events', keep: 90 }, 'Acme keeps message events for 3 months');
    try {
      const to = await audience(h, expect, 12);
      const draft = await campaign(h, expect, to);
      const { mails } = await sentNow(h, expect, draft.id, to);
      const longAgo = Date.now() - 122 * DAY;
      for (const m of mails) await fake(h, 'email').report(m.id, 'delivered', { at: new Date(longAgo).toISOString() });
      for (const m of mails.slice(0, 4)) await fake(h, 'email').report(m.id, 'clicked', { url: SPRING, at: new Date(longAgo + MINUTE).toISOString() });
      await resultsWhen(h, expect, draft.id, (x) => x.clicked.count === 4 && x.delivered.count === 12, 'the clicks to count');
      await later(h, DAY + HOUR);
      const r = await resultsWhen(h, expect, draft.id, (x) => x.expired, 'the results to say the detail expired');
      expect.equal([r.emails, r.delivered.count, r.clicked.count], [12, 12, 4], `the totals still show (${JSON.stringify({ emails: r.emails, delivered: r.delivered, clicked: r.clicked })})`);
      const list = await done(expect, rest(h, SAM), M.EmailCampaignResultContacts, { id: draft.id, event: 'clicked' }, 'asking for the Contacts who clicked');
      expect.equal(list.expired, true, 'the list says its detail has expired');
    } finally {
      if (before) await done(expect, admin, P.RetentionSet, { kind: 'message-events', keep: before.keep }, 'message events kept as before, for later steps');
    }
  },

  'marketing.email-campaign.results.ac8': async ({ h, expect }) => {
    const to = await audience(h, expect, 12);
    const draft = await campaign(h, expect, to);
    const { mails } = await sentNow(h, expect, draft.id, to);
    await delivered(h, mails);
    await clicked(h, mails.slice(0, 10), SPRING);
    await resultsWhen(h, expect, draft.id, (x) => x.clicked.count === 10, 'the 10 clicks to count');
    const assistant = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const clickers = (await done(expect, assistant, M.EmailCampaignResultContacts, { id: draft.id, event: 'clicked' }, 'the assistant listing the clickers')).contactIds;
    expect.equal(clickers.length, 10, 'it finds the 10');
    const input = { selection: { ids: clickers }, columns: ['firstName', 'email'] };
    const approvalId = approvalOf(expect, await call(assistant, C.ExportStart, input), 'the assistant exporting the clickers');
    expect.equal((await done(expect, assistant, R.ApprovalGet, { id: approvalId }, 'polling the approval')).status, 'waiting', 'no file exists until a person approves');
    await approve(h, expect, approvalId);
    const job = expect.done<{ id: string }>(await call(assistant, C.ExportStart, input, { approvalId }), 'the approved export');
    const out = await poll(async () => {
      await h.engine?.settle();
      const now = await done(expect, assistant, C.ExportGet, { id: job.id }, 'reading the export');
      return now.status === 'finished' ? now : null;
    }, 'the export finishing');
    expect.equal(out.count, 10, 'the export holds those 10');
    expect.ok(out.fileId !== null, 'and its file exists now');
  },

  'marketing.email-campaign.results.ac9': async ({ h, expect }) => {
    const to = await audience(h, expect, 2);
    const draft = await campaign(h, expect, to);
    await sentNow(h, expect, draft.id, to);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.EmailCampaignResults, { id: draft.id }), 'not_found', "Birch's Admin asking for its results by id");
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.EmailCampaignResultContacts, { id: draft.id, event: 'clicked' }), 'not_found', 'and for the Contacts behind them');
  },
} satisfies Bindings;
