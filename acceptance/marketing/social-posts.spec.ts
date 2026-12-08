// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as R from '../contracts/records.ts';
import { listedForApproval, waits } from '../_support/platform.ts';
import { ASK_TOOLS, aiUsage, aiUsageUntil, ask, askRaw, callsOf, charged, loggedByInApp, newSince, script } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  BIRCH_ADMIN,
  DAY,
  HOUR,
  LONG,
  M,
  PHOTOS,
  POSTS,
  SAM,
  SHORTS,
  ada,
  after,
  approve,
  asLacking,
  assistantOf,
  attentionAbout,
  calendar,
  call,
  connectPages,
  done,
  draft,
  entries,
  fakeNetwork,
  lacking,
  loggedBy,
  mentions,
  noOtherAccounts,
  page,
  pass,
  postOf,
  refused,
  rest,
  sentTo,
  shaped,
  undoLast,
  withRole,
  words,
} from './helpers.ts';

const BASE = ['social-accounts.connect', 'social.posts.get'];

export const uses: BindingFile['uses'] = {
  'marketing.social.draft.ac1': BASE,
  'marketing.social.draft.ac2': [...BASE, 'social.posts.list'],
  'marketing.social.draft.ac3': [...BASE, 'social.posts.schedule'],
  'marketing.social.draft.ac4': [...BASE, 'social.posts.publish'],
  'marketing.social.draft.ac5': [...BASE, ...ASK_TOOLS, 'social.posts.create', 'social.posts.list', 'wallet.usage.list'],
  'marketing.social.draft.ac6': [...BASE, ...ASK_TOOLS, 'social.posts.create', 'social.posts.list', 'needs-attention.list'],
  'marketing.social.draft.ac7': [...BASE, 'activity-log.undo'],
  'marketing.social.draft.ac8': BASE,
  'marketing.social.draft.ac9': [...BASE, 'contacts.create', 'social.posts.list'],
  'marketing.social.schedule.ac1': [...BASE, 'social.posts.create'],
  'marketing.social.schedule.ac2': [...BASE, 'social.posts.create'],
  'marketing.social.schedule.ac3': [...BASE, 'social.posts.create', 'needs-attention.list'],
  'marketing.social.schedule.ac4': [...BASE, 'social.posts.create'],
  'marketing.social.schedule.ac5': [...BASE, 'social.posts.create', 'campaigns.list', 'social-accounts.list', 'social-accounts.disconnect'],
  'marketing.social.schedule.ac6': [...BASE, 'social.posts.create', 'activity-log.undo'],
  'marketing.social.schedule.ac7': [...BASE, 'social.posts.create'],
  'marketing.social.schedule.ac8': [...BASE, 'social.posts.create', 'approvals.list', 'approvals.decide'],
  'marketing.social.schedule.ac9': [...BASE, 'social.posts.create'],
  'marketing.social.schedule.ac10': [...BASE, 'social.posts.create'],
};

export const pending: BindingFile['pending'] = {
};

const MISSING = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

export default {
  'marketing.social.draft.ac1': async ({ h, expect }) => {
    const short = await page(h, expect);
    const long = await page(h, expect, PHOTOS);
    const shortened = LONG.slice(0, 270);
    const p = await draft(h, expect, { accountIds: [short.account.id, long.account.id], text: LONG, versions: { [short.account.id]: { text: shortened } } });
    const checked = await done(expect, rest(h, SAM), M.PostValidate, { id: p.id }, 'checking both versions');
    expect.equal(checked, { ok: true, problems: [] }, 'both versions are saved and pass the checks');
    const saved = await postOf(h, expect, p.id);
    expect.equal([[...(saved.versions[short.account.id]?.text ?? '')].length, saved.text.length], [270, 400], "the first network's version holds 270 characters");
  },

  'marketing.social.draft.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    await asLacking(h, 'marketing', ['create'], async (d) => refused(expect, await call(d, M.PostCreate, { accountIds: [account.id], text: 'Not allowed.' }), 'forbidden', 'drafting a post'));
    const listed = await done(expect, rest(h, SAM), M.PostList, { accountId: account.id }, "listing the page's posts");
    expect.equal(listed.posts.length, 0, 'nothing is saved');
  },

  'marketing.social.draft.ac3': async ({ h, expect }) => {
    const { account } = await page(h, expect, PHOTOS);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Our kitchen tour.', versions: { [account.id]: { media: [{ url: 'https://cdn.example/tour.mp4', kind: 'video', seconds: 720 }] } } });
    const checked = await done(expect, rest(h, SAM), M.PostValidate, { id: p.id }, 'checking the post');
    const problem = checked.problems.find((q) => q.accountId === account.id);
    expect.ok(!checked.ok && problem !== undefined, 'the check finds a problem on that account');
    mentions(expect, problem?.message ?? '', [account.name, '3 minutes'], 'naming the Channel account and the 3-minute limit');
    refused(expect, await call(rest(h, SAM), M.PostSchedule, { id: p.id, at: after(h, DAY) }), 'invalid_input', 'scheduling it');
  },

  'marketing.social.draft.ac4': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'New prices from Monday.', notes: 'check price with client' });
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    await pass(h, 60_000);
    const received = sentTo(h, ref);
    expect.equal(received.length, 1, 'the network receives the post');
    expect.ok(!JSON.stringify(received).includes('check price with client'), 'what the fake social network receives holds no note');
  },

  'marketing.social.draft.ac5': async ({ h, expect }) => {
    await funded(h, expect);
    const { account } = await page(h, expect);
    const before = await aiUsage(h, expect);
    const texts = ['Our new spring menu is here.', 'Fresh bread every morning on the new menu.', 'Soups made in house: see the new menu.'];
    script(h, [{ tools: texts.map((text) => ({ tool: 'social.posts.create', input: { accountIds: [account.id], text } })) }, { text: 'Three drafts are ready for you to check.' }]);
    const asked = await ask(h, expect, 'Draft three posts about the new menu');
    const made = callsOf(asked, 'social.posts.create');
    expect.ok(made.length === 3 && made.every((c) => c.ok), `the assistant drafts three posts (${JSON.stringify(made).slice(0, 300)})`);
    const listed = (await done(expect, rest(h, SAM), M.PostList, { accountId: account.id }, "listing the page's posts")).posts.filter((p) => texts.includes(p.text));
    expect.equal(listed.length, 3, 'three drafts appear');
    expect.ok(listed.every((p) => p.status === 'draft' && p.scheduledAt === null), `none is scheduled (${JSON.stringify(listed.map((p) => [p.status, p.scheduledAt]))})`);
    const events = newSince(await aiUsageUntil(h, expect, (e) => charged(newSince(e, before)).length > 0, 'the AI charge'), before);
    expect.ok(charged(events).length > 0 && (asked.message.cost?.amountMicros ?? 0) > 0, "the AI cost is charged to Acme's Wallet");
    const first = listed[0];
    if (first) await loggedByInApp(h, expect, first.id, SAM, 'the draft');
  },

  'marketing.social.draft.ac6': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const text = `A draft the Wallet cannot pay for ${Date.now().toString(36)}`;
    script(h, [{ tool: 'social.posts.create', input: { accountIds: [account.id], text } }, { text: 'Drafted.' }]);
    await withEmptyWallet(h, async () => {
      const said = refused(expect, await askRaw(h, 'Draft a post about our opening hours'), 'quota_exceeded', 'asking for a draft the Wallet cannot cover');
      mentions(expect, said, ['wallet'], 'the answer says the Wallet is empty');
      const items = await attentionAbout(h, expect, ['wallet']);
      expect.ok(items.some((i) => i.fix.tool !== null || i.fix.url !== null), `Needs attention says the Wallet is empty, with a way to fund it (${JSON.stringify(items.map((i) => [i.title, i.fix]))})`);
    });
    const listed = await done(expect, rest(h, SAM), M.PostList, { accountId: account.id }, "listing the page's posts");
    expect.ok(!listed.posts.some((p) => p.text === text), 'no draft is made');
  },

  'marketing.social.draft.ac7': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'First words.' });
    await done(expect, rest(h, SAM), M.PostUpdate, { id: p.id, text: 'Second words.' }, 'changing its text');
    const before = (await entries(h, p.id)).length;
    await undoLast(h, expect, rest(h, SAM), p.id, 'undoing the change');
    expect.equal((await postOf(h, expect, p.id)).text, 'First words.', 'the previous text is back');
    expect.equal((await entries(h, p.id)).length, before + 1, 'both changes stay in the Activity log');
  },

  'marketing.social.draft.ac8': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Acme draft.' });
    const theirs = await call(rest(h, BIRCH_ADMIN, 'Birch'), M.PostGet, { id: p.id });
    const missing = await call(rest(h, BIRCH_ADMIN, 'Birch'), M.PostGet, { id: MISSING });
    expect.refused(theirs, 'not_found', "Birch's Admin opening Acme's draft by id");
    expect.equal(theirs, missing, 'exactly as for an id that never existed');
  },

  'marketing.social.draft.ac9': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const a = await ada(h, expect);
    const agent = h.liveAgent('Acme', { talkingTo: a.id, tools: ['social.posts.create', 'social.posts.publish'] });
    const outcome = await call(agent.driver('internal'), M.PostCreate, { accountIds: [account.id], text: 'Posted by the agent.' });
    expect.ok(!outcome.ok, `it has no posting tool (${JSON.stringify(outcome).slice(0, 300)})`);
    const listed = await done(expect, rest(h, SAM), M.PostList, { accountId: account.id }, "listing the page's posts");
    expect.equal(listed.posts.length, 0, 'nothing is drafted or published');
  },

  'marketing.social.schedule.ac1': async ({ h, expect }) => {
    const { accounts, refs } = await connectPages(h, expect, 2);
    const at = after(h, 2 * HOUR);
    const p = await draft(h, expect, { accountIds: accounts.map((a) => a.id), text: 'See you Tuesday.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at }, 'scheduling it for Tuesday at 09:00');
    expect.equal(refs.map((ref) => sentTo(h, ref).length), [0, 0], 'nothing goes before its time');
    await pass(h, 2 * HOUR + 60_000);
    expect.equal(refs.map((ref) => sentTo(h, ref).length), [1, 1], "at its time each account's version reaches the network once");
    const done2 = await postOf(h, expect, p.id);
    expect.equal(done2.status, 'published', 'the post shows as published');
    expect.ok(done2.targets.length === 2 && done2.targets.every((t) => t.status === 'published' && (t.url ?? '').startsWith('https://')), "with each account's link");
  },

  'marketing.social.schedule.ac2': async ({ h, expect }) => {
    const { account } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Not mine to schedule.' });
    await withRole(h, SAM, lacking('marketing', ['publish']), async () => refused(expect, await call(rest(h, SAM), M.PostSchedule, { id: p.id, at: after(h, DAY) }), 'forbidden', 'scheduling it'));
    expect.equal((await postOf(h, expect, p.id)).status, 'draft', 'nothing is scheduled');
  },

  'marketing.social.schedule.ac3': async ({ h, expect }) => {
    const { accounts, refs } = await connectPages(h, expect, 2);
    const [first, second] = accounts;
    const [refused1, ok2] = refs;
    if (!first || !second || !refused1 || !ok2) throw new Error('two pages expected');
    const p = await draft(h, expect, { accountIds: [first.id, second.id], text: 'With a picture.', media: [{ url: 'https://cdn.example/tiny.jpg', kind: 'image' }] });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: after(h, HOUR) }, 'scheduling it');
    fakeNetwork(h).rejectNext(refused1, 'The image is too small.');
    await pass(h, HOUR + 60_000);
    const out = await postOf(h, expect, p.id);
    const t1 = out.targets.find((t) => t.accountId === first.id);
    const t2 = out.targets.find((t) => t.accountId === second.id);
    expect.equal([t1?.status, t2?.status], ['failed', 'published'], 'that account shows failed and the other is published');
    mentions(expect, t1?.reason ?? '', ['too small'], "with the network's reason");
    const items = await attentionAbout(h, expect, [first.name]);
    expect.ok(items.some((i) => i.fix.tool === 'social.posts.publish'), `Needs attention lists the failed account with a retry (${JSON.stringify(items.map((i) => [i.title, i.fix.tool]))})`);
  },

  'marketing.social.schedule.ac4': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Only once, please.' });
    await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: after(h, HOUR) }, 'scheduling it');
    h.fakes.marketing.behaveNext('timeout-after-accept');
    await pass(h, HOUR + 60_000);
    await pass(h, 30 * 60_000);
    expect.equal(sentTo(h, ref).length, 1, 'the post exists once on the network, never twice');
    expect.equal((await postOf(h, expect, p.id)).status, 'published', 'and shows as published');
  },

  'marketing.social.schedule.ac5': async ({ h, expect }) => {
    await noOtherAccounts(h, expect);
    const { account, ref } = await page(h, expect);
    const first = after(h, 2 * HOUR);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Monday tip.' });
    const out = await done(expect, rest(h, SAM), M.PostSchedule, { id: p.id, at: first, repeat: { every: 'week', count: 4 } }, 'repeating it every Monday at 09:00 for 4 weeks');
    expect.equal(out.repeats.length, 3, 'three more occurrences are made');
    await pass(h, 3 * 7 * DAY + 3 * HOUR);
    expect.equal(sentTo(h, ref).length, 4, 'it is published 4 times');
    const listed = await calendar(h, expect, { from: new Date(Date.parse(first) - HOUR).toISOString(), to: new Date(Date.parse(first) + 22 * DAY).toISOString(), accountId: account.id });
    const times = listed.campaigns.map((c) => c.scheduledAt);
    expect.equal(times, [0, 1, 2, 3].map((w) => new Date(Date.parse(first) + w * 7 * DAY).toISOString()), 'each shown on the calendar on its own week');
  },

  'marketing.social.schedule.ac6': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Out it goes.' });
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    await pass(h, 60_000);
    const published = (await entries(h, p.id)).filter((e) => e.principalKind === 'user' && e.principalId === h.world.user(SAM).id).at(-1);
    const outcome = await call(rest(h, SAM), R.ActivityUndo, { entryId: published?.id ?? MISSING });
    expect.ok(!outcome.ok, 'the undo is refused');
    mentions(expect, words(outcome), ['cannot be undone'], 'the tool says publishing cannot be undone');
    expect.equal([(await postOf(h, expect, p.id)).status, sentTo(h, ref).length], ['published', 1], 'nothing changes');
  },

  'marketing.social.schedule.ac7': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'To be taken down.' });
    await done(expect, rest(h, SAM), M.PostPublish, { id: p.id }, 'publishing it');
    await pass(h, 60_000);
    expect.equal(sentTo(h, ref).length, 1, 'it is on the network');
    const deleted = await done(expect, rest(h, SAM), M.PostDelete, { id: p.id }, 'deleting it');
    expect.equal(sentTo(h, ref).length, 0, 'the fake network removes it');
    expect.equal(deleted.status, 'removed', 'the post shows as deleted');
    await loggedBy(h, expect, p.id, SAM, 'the delete');
  },

  'marketing.social.schedule.ac8': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'The assistant wants this out.' });
    const { driver } = assistantOf(h);
    const input = { id: p.id, at: after(h, HOUR) };
    const id = waits(expect, await call(driver, M.PostSchedule, input), 'the assistant scheduling the post');
    await listedForApproval(h, expect, id);
    expect.equal([sentTo(h, ref).length, (await postOf(h, expect, p.id)).status], [0, 'draft'], 'it is not published until someone approves');
    await approve(h, expect, id);
    const sent = shaped(expect, M.PostSchedule, await call(driver, M.PostSchedule, input, { approvalId: id }), 'the assistant scheduling again with the approval');
    expect.equal(sent.post.status, 'scheduled', 'once approved it is scheduled');
    await pass(h, HOUR + 60_000);
    expect.equal(sentTo(h, ref).length, 1, 'and published at its time');
  },

  'marketing.social.schedule.ac9': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect, SHORTS);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'A short clip.', media: [{ url: 'https://cdn.example/clip.mp4', kind: 'video', seconds: 30 }] });
    const out = await done(expect, assistantOf(h).driver, M.PostPublish, { id: p.id }, 'the assistant publishing the post');
    expect.equal(out.post.status, 'draft', 'the post stays a draft for a person to finish');
    mentions(expect, out.note ?? '', ['only draft'], "the response names the network's rule");
    expect.equal(sentTo(h, ref, SHORTS).length, 0, 'nothing goes out');
  },

  'marketing.social.schedule.ac10': async ({ h, expect }) => {
    const { account, ref } = await page(h, expect, POSTS);
    const p = await draft(h, expect, { accountIds: [account.id], text: 'Open on Sunday.' });
    const outcome = await call(assistantOf(h).driver, M.PostPublish, { id: p.id });
    expect.refused(outcome, 'closed_to_surface', 'the assistant publishing to the business profile');
    mentions(expect, words(outcome), ['outside agents'], 'the response says the provider closes this action to outside agents');
    expect.equal(sentTo(h, ref, POSTS).length, 0, 'nothing goes out');
  },
} satisfies Bindings;
