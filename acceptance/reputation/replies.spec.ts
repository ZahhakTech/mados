// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import * as AI from '../contracts/ai.ts';
import { ReplySuggest } from '../contracts/reputation-ai.ts';
import { ASK_TOOLS, aiUsage, aiUsageUntil, ask, callsOf, charged, newSince, panel, script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { LIVE_TOOLS, W, chain, key, live, poll, trigger, wait, type Step } from '../_support/workflows.ts';
import {
  BIRCH_ADMIN,
  M,
  PROFILE,
  SAM,
  asLacking,
  assistantOf,
  call,
  connectSite,
  done,
  entries,
  fakeSite,
  fifteenMinutes,
  lastEntry,
  leftAndRead,
  loggedBy,
  mentions,
  refused,
  rest,
  reviewByBody,
  words,
} from './helpers.ts';

export const uses: BindingFile['uses'] = {
  'reputation.review.reply.ac1': ['review-sources.connect', 'reviews.list'],
  'reputation.review.reply.ac2': ['review-sources.connect', 'reviews.list'],
  'reputation.review.reply.ac3': ['review-sources.connect', 'reviews.list'],
  'reputation.review.reply.ac4': ['review-sources.connect', 'reviews.list', 'activity-log.undo'],
  'reputation.review.reply.ac5': ['review-sources.connect', 'reviews.list'],
  'reputation.review.reply.ac6': ['review-sources.connect', 'reviews.list', ...ASK_TOOLS, 'reviews.reply.suggest', 'assistant.previews.confirm', 'wallet.usage.list'],
  'reputation.review.reply.ac7': ['review-sources.connect', 'reviews.list', ...LIVE_TOOLS, 'workflows.enrollments.list', 'reviews.reply.suggest'],
  'reputation.review.reply.ac8': ['review-sources.connect', 'reviews.list'],
  'reputation.review.reply.ac9': ['review-sources.connect', 'reviews.list'],
};

export const pending: BindingFile['pending'] = {
};

const siteReply = (h: Parameters<typeof fakeSite>[0], ref: string, body: string) => fakeSite(h).reviews(ref).find((r) => r.body === body)?.reply?.body ?? null;

export default {
  'reputation.review.reply.ac1': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 2, body: 'Cold food.', author: 'Tom' });
    const out = await done(expect, rest(h, SAM), M.ReviewReply, { id: review.id, body: 'Sorry, Tom. Please come back as our guest.' }, 'replying');
    expect.equal(siteReply(h, connected.ref, 'Cold food.'), 'Sorry, Tom. Please come back as our guest.', 'the reply shows under the review on the site');
    expect.equal({ replied: out.replied, body: out.reply?.body }, { replied: true, body: 'Sorry, Tom. Please come back as our guest.' }, 'and here, the review showing as replied');
    await loggedBy(h, expect, review.id, SAM, 'the reply');
  },

  'reputation.review.reply.ac2': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 3, body: 'Average visit.', author: 'Uma' });
    await asLacking(h, 'reputation', ['send'], async (d) => refused(expect, await call(d, M.ReviewReply, { id: review.id, body: 'Thanks!' }), 'forbidden', 'replying'));
    expect.equal(siteReply(h, connected.ref, 'Average visit.'), null, 'nothing is posted');
  },

  'reputation.review.reply.ac3': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const left = fakeSite(h).leave(connected.ref, { rating: 1, body: 'Never again.', author: 'Vic' });
    await fifteenMinutes(h);
    fakeSite(h).remove(connected.ref, left.id);
    await fifteenMinutes(h);
    const review = await reviewByBody(h, expect, connected.source.id, 'Never again.');
    const message = refused(expect, await call(rest(h, SAM), M.ReviewReply, { id: review.id, body: 'We are sorry.' }), 'invalid_input', 'replying to a removed review');
    mentions(expect, message, ['no longer exists'], 'the error says the review no longer exists');
    const after = await done(expect, rest(h, SAM), M.ReviewGet, { id: review.id }, 'reading the review');
    expect.equal(after.replied, false, 'nothing is posted');
  },

  'reputation.review.reply.ac4': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 4, body: 'Nice cakes.', author: 'Wes' });
    await done(expect, rest(h, SAM), M.ReviewReply, { id: review.id, body: 'Thank you, Wes!' }, 'replying');
    const last = await lastEntry(h, review.id);
    const outcome = await call(rest(h, SAM), R.ActivityUndo, { entryId: last.id });
    expect.ok(!outcome.ok, 'the undo is refused');
    mentions(expect, words(outcome), ['cannot be undone', 'edit', 'delete'], 'the tool says a posted reply cannot be undone, and offers to edit or delete it');
    expect.equal(siteReply(h, connected.ref, 'Nice cakes.'), 'Thank you, Wes!', 'the reply stays posted');
  },

  'reputation.review.reply.ac5': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 5, body: 'Perfect day.', author: 'Xia' });
    await done(expect, rest(h, SAM), M.ReviewReply, { id: review.id, body: 'Thanks, Xia.' }, 'replying');
    await done(expect, rest(h, SAM), M.ReplyUpdate, { id: review.id, body: 'Thank you so much, Xia!' }, 'editing the reply');
    expect.equal(siteReply(h, connected.ref, 'Perfect day.'), 'Thank you so much, Xia!', 'the site shows the new text');
    const log = JSON.stringify(await entries(h, review.id));
    expect.ok(log.includes('Thanks, Xia.') && log.includes('Thank you so much, Xia!'), 'the Activity log holds both versions');
  },

  'reputation.review.reply.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 2, body: `The soup was cold (${Date.now().toString(36)}).`, author: 'Gus' });
    const before = await aiUsage(h, expect);
    script(h, [{ tool: ReplySuggest.name, input: { id: review.id } }, { text: 'Thank you, Gus. We are sorry the soup was cold and will put it right on your next visit.' }, { text: 'I drafted a reply for you to check.' }]);
    const asked = await ask(h, expect, 'Suggest a reply to this review', { context: { screen: 'review', recordId: review.id } });
    let drafted = await reviewByBody(h, expect, connected.source.id, review.body);
    if (drafted.replyDraft === null) {
      const card = asked.message.previews.find((c) => c.tool === ReplySuggest.name);
      if (card) await done(expect, panel(h), AI.PreviewConfirm, { id: card.id }, "the User clicking 'Create'");
      drafted = await reviewByBody(h, expect, connected.source.id, review.body);
    }
    expect.ok(callsOf(asked, ReplySuggest.name).length + asked.message.previews.filter((c) => c.tool === ReplySuggest.name).length > 0, 'the assistant asks for a suggested reply');
    expect.ok((drafted.replyDraft ?? '').length > 0, `a draft reply appears (${drafted.replyDraft ?? 'none'})`);
    expect.equal(drafted.reply, null, 'nothing is posted');
    expect.ok(fakeSite(h).reviews(connected.ref).every((r) => r.reply === null), 'and the site shows no reply');
    const events = newSince(await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length > 0, 'the AI charge'), before);
    expect.ok(charged(events).length > 0, 'its cost is charged to the Wallet');
  },

  'reputation.review.reply.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const connected = await connectSite(h, expect);
    const draftStep: Step = {
      id: key('reply'),
      kind: 'ai',
      task: 'agent',
      prompt: 'Draft a reply to the review that started this workflow, for a person to post.',
      agent: { tools: [ReplySuggest.name], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 5 },
      branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    } as Step;
    const workflow = await live(h, expect, `Draft replies ${Date.now().toString(36)}`, chain([trigger('review.received', { sourceId: connected.source.id })], [wait(1, 'minutes'), draftStep]));
    const body = `It was fine, nothing special (${Date.now().toString(36)}).`;
    fakeSite(h).leave(connected.ref, { rating: 3, body, author: 'Hana' });
    await fifteenMinutes(h);
    const review = await reviewByBody(h, expect, connected.source.id, body);
    await poll(async () => {
      const list = await done(expect, rest(h, SAM), W.EnrollmentList, { workflowId: workflow.id, limit: 10 }, "listing the workflow's runs");
      return list.enrollments.length > 0 ? list.enrollments : null;
    }, 'the workflow starting on the new review', 30_000);
    script(h, [{ tool: ReplySuggest.name, input: { id: review.id } }, { text: 'Thank you, Hana. We would love to make your next visit a special one.' }, { text: 'Drafted.' }]);
    await h.clock.advance(2 * 60_000);
    await h.engine?.settle();
    const after = await poll(async () => {
      const r = await reviewByBody(h, expect, connected.source.id, body);
      return r.replyDraft !== null ? r : null;
    }, 'the draft reply on the review', 30_000);
    expect.ok((after.replyDraft ?? '').length > 0, `a draft reply is saved on the review (${after.replyDraft ?? 'none'})`);
    expect.equal(after.reply, null, 'nothing is posted');
    expect.ok(fakeSite(h).reviews(connected.ref).every((r) => r.reply === null), 'and the site shows no reply');
  },

  'reputation.review.reply.ac8': async ({ h, expect }) => {
    const connected = await connectSite(h, expect, { site: PROFILE, reviews: [{ rating: 2, body: 'Slow service at the counter.', author: 'Yan' }] });
    const review = await reviewByBody(h, expect, connected.source.id, 'Slow service at the counter.');
    const outcome = await call(assistantOf(h).driver, M.ReviewReply, { id: review.id, body: 'Sorry about that.' });
    expect.refused(outcome, 'closed_to_surface', 'the assistant replying on the business profile');
    mentions(expect, words(outcome), ['outside agents'], 'the response says the provider closes this to outside agents');
    expect.equal(fakeSite(h, PROFILE).reviews(connected.ref)[0]?.reply ?? null, null, 'nothing is posted');
  },

  'reputation.review.reply.ac9': async ({ h, expect }) => {
    const connected = await connectSite(h, expect);
    const review = await leftAndRead(h, expect, connected, { rating: 4, body: 'Good value.', author: 'Zed' });
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), M.ReviewReply, { id: review.id, body: 'From Birch.' }), 'not_found', "Birch's Admin replying to Acme's review by id");
    expect.equal(siteReply(h, connected.ref, 'Good value.'), null, 'nothing is posted');
  },
} satisfies Bindings;
