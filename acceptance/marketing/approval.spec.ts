// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as W from '../contracts/workflows.ts';
import { chain, live, trigger, type Step } from '../_support/workflows.ts';
import {
  ACME_OWNER,
  ADMIN,
  DAY,
  HOUR,
  KIM,
  LEE,
  M,
  SAM,
  after,
  asLacking,
  assistantOf,
  attentionAbout,
  call,
  connectPages,
  done,
  draft,
  entries,
  ident,
  lacking,
  mentions,
  noOtherAccounts,
  notifiedAbout,
  page,
  pass,
  poll,
  postOf,
  refused,
  rest,
  sentTo,
  tokenOf,
  visitor,
  withRole,
  words,
} from './helpers.ts';

const BASE = ['social-accounts.connect', 'social.posts.create', 'social.posts.get'];

export const uses: BindingFile['uses'] = {
  'marketing.campaign.approval.ac1': BASE,
  'marketing.campaign.approval.ac2': [...BASE, 'notifications.list'],
  'marketing.campaign.approval.ac3': BASE,
  'marketing.campaign.approval.ac4': BASE,
  'marketing.campaign.approval.ac5': [...BASE, 'social.posts.update'],
  'marketing.campaign.approval.ac6': [...BASE, 'social.posts.schedule', 'needs-attention.list'],
  'marketing.campaign.approval.ac7': [...BASE, 'social.posts.update'],
  'marketing.campaign.approval.ac8': [...BASE, 'campaigns.review-links.open'],
  'marketing.campaign.approval.ac9': [...BASE, 'campaigns.review-links.open', 'social-accounts.list', 'social-accounts.disconnect'],
  'marketing.campaign.approval.ac10': BASE,
  'marketing.campaign.approval.ac11': [...BASE, 'workflows.create', 'workflows.publish', 'workflows.unpublish', 'workflows.enrollments.list', 'workflows.enrollments.get'],
  'marketing.campaign.approval.ac12': BASE,
};

const owner = (h: Parameters<typeof rest>[0]) => h.world.user(ACME_OWNER).id;

export default {
  'marketing.campaign.approval.ac1': async ({ h, expect }) => {
    const { accounts } = await connectPages(h, expect, 2);
    const p = await draft(h, expect, { accountIds: accounts.map((a) => a.id), text: 'For the client to approve.' }, ADMIN);
    const asked = await done(expect, rest(h, ADMIN), M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }, "the Admin sending it to Acme's Owner");
    const decided = await done(expect, rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'approve', contentVersion: asked.contentVersion }, "Acme's Owner approving it");
    expect.equal(decided.campaignStatus, 'scheduled', 'the post becomes scheduled');
    const log = await entries(h, [p.id, asked.id]);
    expect.ok(log.some((e) => e.principalKind === 'user' && e.principalId === h.world.user(ADMIN).id && e.lines.some((l) => l.recordId === asked.id)), 'the Activity log names the Admin as requester');
    expect.ok(log.some((e) => e.principalKind === 'user' && e.principalId === owner(h) && e.lines.some((l) => l.recordId === p.id && JSON.stringify(l.after).includes('approved'))), 'and the Owner as approver');
  },

  'marketing.campaign.approval.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'A rather long post that the client may not like at all.' });
    await done(expect, rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }, "Sam sending it to Acme's Owner");
    const before = await notifiedAbout(h, expect, SAM, p.id);
    const decided = await done(expect, rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'reject', comment: 'too long' }, "the Owner rejecting it with 'too long'");
    expect.equal(decided.campaignStatus, 'draft', 'the post is a draft again');
    const after2 = await postOf(h, expect, p.id);
    expect.equal([after2.status, after2.approvalComment], ['draft', 'too long'], 'with the comment on it');
    expect.ok((await notifiedAbout(h, expect, SAM, p.id)) > before, 'Sam gets a Notification');
  },

  'marketing.campaign.approval.ac3': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Not for approval yet.' });
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }), 'forbidden', 'sending it for approval'));
    expect.equal((await postOf(h, expect, p.id)).approval, 'none', 'nothing is sent');
  },

  'marketing.campaign.approval.ac4': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Who may see this?' });
    await withRole(h, KIM, lacking('marketing', ['view']), async () => {
      const message = refused(expect, await call(rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [h.world.user(KIM).id] }), 'invalid_input', 'naming Kim as the approver', 'approverIds');
      mentions(expect, message, ['Kim', 'cannot see'], 'naming Kim as unable to see the Campaign');
    });
    expect.equal((await postOf(h, expect, p.id)).approval, 'none', 'no request is sent');
  },

  'marketing.campaign.approval.ac5': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'The first words.' });
    const asked = await done(expect, rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }, 'sending it for approval');
    await done(expect, rest(h, SAM), M.PostUpdate, { id: p.id, text: 'Sam changed the words.' }, 'Sam editing its text');
    const outcome = await call(rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'approve', contentVersion: asked.contentVersion });
    refused(expect, outcome, 'invalid_input', 'the Owner approving the version first shown', 'contentVersion');
    mentions(expect, words(outcome), ['Sam changed the words.'], 'the conflict shows the new text');
    expect.ok((await postOf(h, expect, p.id)).approval !== 'approved', 'the post is not approved');
  },

  'marketing.campaign.approval.ac6': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const at = after(h, 3 * HOUR);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Waiting for the client at its time.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at }, 'scheduling it');
    await done(expect, rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }, 'sending it for approval');
    await pass(h, 3 * HOUR + 10 * 60_000);
    expect.equal(sentTo(h, ref).length, 0, 'nothing is published');
    const now2 = await postOf(h, expect, p.id);
    expect.equal([now2.status, now2.approval], ['waiting-approval', 'requested'], 'the post keeps its request open');
    const items = await attentionAbout(h, expect, ['approval'], SAM);
    expect.ok(items.some((i) => i.fix.tool === 'campaigns.reschedule'), `Needs attention lists it with a way to reschedule (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
  },

  'marketing.campaign.approval.ac7': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Approved for tomorrow.', media: [{ url: 'https://cdn.example/first.jpg', kind: 'image' }], scheduledAt: after(h, 4 * HOUR) });
    await done(expect, rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }, 'sending it for approval');
    await done(expect, rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'approve' }, 'the Owner approving it');
    expect.equal((await postOf(h, expect, p.id)).status, 'scheduled', 'it is scheduled');
    await done(expect, rest(h, SAM), M.PostUpdate, { id: p.id, media: [{ url: 'https://cdn.example/second.jpg', kind: 'image' }] }, 'Sam changing its image');
    const changed = await postOf(h, expect, p.id);
    expect.equal([changed.approval, changed.status], ['requested', 'waiting-approval'], 'it goes back to needing approval');
    await pass(h, 4 * HOUR + 10 * 60_000);
    expect.equal(sentTo(h, ref).length, 0, 'and is not published at its time');
  },

  'marketing.campaign.approval.ac8': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'For the outside reviewer.' });
    const other = await draft(h, expect, { accountIds: [account.id], text: 'Another post.' });
    const email = ident(h, 'owner@acme.example');
    const link = await done(expect, rest(h, SAM), M.LinkCreate, { id: p.id, email }, 'Sam making a review link');
    const token = tokenOf(link.url);
    const opened = await done(expect, visitor(h), M.LinkOpen, { link: token }, 'the reviewer opening the link');
    expect.equal([opened.campaign.id, opened.waiting], [p.id, true], 'it opens the post, waiting for a decision');
    const decided = await done(expect, visitor(h), M.ApprovalDecide, { id: p.id, decision: 'approve', link: token, contentVersion: opened.campaign.contentVersion }, 'the reviewer approving');
    expect.equal(decided.campaignStatus, 'scheduled', 'the post becomes scheduled');
    const decision = (await entries(h, p.id)).find((e) => e.principalKind === 'visitor' && JSON.stringify(e.lines).includes(`review-link:${link.id}`));
    expect.ok(decision !== undefined && JSON.stringify(decision.lines).includes(email), 'the Activity log names the review link and its email');
    refused(expect, await call(visitor(h), M.ApprovalDecide, { id: other.id, decision: 'approve', link: token }), 'not_found', 'the link deciding another Campaign');
  },

  'marketing.campaign.approval.ac9': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'A link that will expire.' });
    const link = await done(expect, rest(h, SAM), M.LinkCreate, { id: p.id, email: ident(h, 'owner@acme.example') }, 'Sam making a review link');
    await noOtherAccounts(h, expect);
    await pass(h, 8 * DAY);
    const outcome = await call(visitor(h), M.LinkOpen, { link: tokenOf(link.url) });
    refused(expect, outcome, 'forbidden', 'opening the link 8 days later');
    mentions(expect, words(outcome), ['expired'], 'refused as expired');
    const after2 = await postOf(h, expect, p.id);
    expect.equal([after2.status, after2.approval], ['draft', 'requested'], 'nothing changes');
  },

  'marketing.campaign.approval.ac10': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const { driver } = assistantOf(h);
    const p = await done(expect, driver, M.PostCreate, { accountIds: [account.id], text: 'Drafted by the assistant.' }, 'the assistant drafting a post');
    await done(expect, driver, M.ApprovalRequest, { id: p.id, approverIds: [owner(h)] }, 'the assistant requesting approval');
    const outcome = await call(driver, M.ApprovalDecide, { id: p.id, decision: 'approve' });
    expect.ok(!outcome.ok, `an agent never gives approval (${JSON.stringify(outcome)})`);
    expect.equal((await postOf(h, expect, p.id)).approval, 'requested', 'the post stays waiting until a person decides');
  },

  'marketing.campaign.approval.ac11': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const step = { id: 'clientcheck', kind: 'approval', about: 'post', approverIds: [owner(h)], subject: 'Please approve this post', waitHours: 48, branches: [{ id: 'approved', next: null }, { id: 'rejected', next: null }, { id: 'no-answer', next: null }] } as unknown as Step;
    const wf = await live(h, expect, `Client check ${Date.now().toString(36)}`, chain([trigger('social-post.drafted')], [step]), { who: ADMIN });
    try {
      const p = await draft(h, expect, { accountIds: [account.id], text: 'For the client check.', tags: ['client-check'] });
      const e = await poll(async () => {
        const list = await done(expect, rest(h, ADMIN), W.EnrollmentList, { workflowId: wf.id, limit: 50 }, "listing the workflow's runs");
        const found = list.enrollments[0];
        if (!found) return null;
        const run = await done(expect, rest(h, ADMIN), W.EnrollmentGet, { id: found.id }, 'reading the run');
        return run.waitingOn?.kind === 'approval' ? run : null;
      }, 'the run waiting at the approval step', 30_000);
      expect.equal((await postOf(h, expect, p.id)).approval, 'requested', "the post waits for the Owner's decision");
      await done(expect, rest(h, ACME_OWNER), M.ApprovalDecide, { id: p.id, decision: 'approve' }, 'the Owner approving it');
      const after = await poll(async () => {
        const run = await done(expect, rest(h, ADMIN), W.EnrollmentGet, { id: e.id }, 'reading the run');
        return run.status !== 'active' ? run : null;
      }, 'the run carrying on', 30_000);
      expect.equal(after.log.find((l) => l.stepId === 'clientcheck' && l.branch !== null)?.branch ?? null, 'approved', "the workflow takes its 'approved' branch once the Owner decides");
    } finally {
      await done(expect, rest(h, ADMIN), W.Unpublish, { id: wf.id }, 'stopping the workflow, so later steps\' posts start nothing');
    }
  },

  'marketing.campaign.approval.ac12': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'For Acme only.' });
    const message = refused(expect, await call(rest(h, SAM), M.ApprovalRequest, { id: p.id, approverIds: [h.world.user(LEE).id] }), 'invalid_input', 'naming Lee as the approver', 'approverIds');
    expect.ok(!/\bLee\b/.test(message), `refused as an unknown User, never named (${message})`);
    expect.equal((await postOf(h, expect, p.id)).approval, 'none', 'no request is sent');
  },
} satisfies Bindings;
