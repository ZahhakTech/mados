// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CHANNEL_TOOLS, castAccount, handle, unique, writeIn } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import {
  W, addTag, call, chain, draft, enrolled, get, key, live, refused, rest, settle, skipped, stepLog, trigger, wait, type Step,
} from '../_support/workflows.ts';
import { CORE, REFUSED, addRefused } from './helpers-actions-a.ts';

const IG = 'Acme Instagram';

async function commentPrice(h: Harness, expect: Expect, steps: Step[]) {
  const account = await castAccount(h, expect, IG);
  const phrase = unique('price');
  const w = await live(h, expect, 'Comment price', chain([trigger(W.TRIGGERS.socialComment, { channelAccountId: account.id, match: { type: 'contains', phrase } })], steps));
  return { account, w, phrase };
}

async function comments(h: Harness, expect: Expect, workflowId: string, phrase: string) {
  const who = handle('ada');
  const wrote = await writeIn(h, expect, 'instagram', { account: IG, from: who, name: 'Ada Lovelace', body: `${phrase} please`, kind: 'comment', postId: 'post-spring' });
  const e = await enrolled(h, expect, workflowId, wrote.conversation.contactId, "Ada's comment to start 'Comment price'");
  return { who, wrote, e };
}

const reply = (extra: Partial<Extract<Step, { kind: 'comment-reply' }>>): Step => ({ id: key('reply'), kind: 'comment-reply', ...extra });

const TOOLS = [...CORE, ...CHANNEL_TOOLS];

export const uses: BindingFile['uses'] = {
  'workflows.action.comment-reply.ac1': TOOLS,
  'workflows.action.comment-reply.ac2': REFUSED,
  'workflows.action.comment-reply.ac3': TOOLS,
  'workflows.action.comment-reply.ac4': TOOLS,
  'workflows.action.comment-reply.ac5': [...REFUSED, 'workflows.update', 'workflows.publish'],
};

export default {
  'workflows.action.comment-reply.ac1': async ({ h, expect }) => {
    const step = reply({ publicReply: 'Thanks! Prices are in your inbox.', privateMessage: 'Here is our price list.' });
    const { w, phrase } = await commentPrice(h, expect, [step]);
    const mark = fake(h, 'instagram').sent.length;
    const { who, wrote, e: started } = await comments(h, expect, w.id, phrase);
    const e = await settle(h, expect, started.id);
    expect.equal(stepLog(expect, e, step.id, 'the reply step').outcome, 'done', 'the reply step is done');
    const sent = fake(h, 'instagram').sent.slice(mark);
    const publicReplies = sent.filter((m) => m.reply === 'public' && m.to === wrote.externalId);
    const privateReplies = sent.filter((m) => m.reply === 'private' || (m.reply === undefined && m.to === who));
    expect.equal(publicReplies.length, 1, 'a public reply shows under her comment');
    expect.equal(privateReplies.length, 1, 'one private message reaches her');
  },

  'workflows.action.comment-reply.ac2': async ({ h, expect }) => {
    await addRefused(h, expect, 'Comment price', reply({ publicReply: 'Thanks!' }));
  },

  'workflows.action.comment-reply.ac3': async ({ h, expect }) => {
    const step = reply({ publicReply: 'Thanks!' });
    const { w, phrase } = await commentPrice(h, expect, [wait(5), step]);
    const mark = fake(h, 'instagram').sent.length;
    const { wrote, e: started } = await comments(h, expect, w.id, phrase);
    await fake(h, 'instagram').remove(wrote.externalId);
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active');
    skipped(expect, e, step.id, ['comment deleted'], 'a reply to a deleted comment');
    expect.equal(fake(h, 'instagram').sent.length, mark, 'nothing is sent');
  },

  'workflows.action.comment-reply.ac4': async ({ h, expect }) => {
    const first = reply({ privateMessage: 'Here is our price list.' });
    const second = reply({ privateMessage: 'One more thing.' });
    const { w, phrase } = await commentPrice(h, expect, [first, second]);
    const { e: started } = await comments(h, expect, w.id, phrase);
    const e = await settle(h, expect, started.id);
    expect.equal(stepLog(expect, e, first.id, 'the first private reply').outcome, 'done', 'the first private reply is sent');
    skipped(expect, e, second.id, ['private'], "a second private reply, against the network's one-private-reply rule");
  },

  'workflows.action.comment-reply.ac5': async ({ h, expect }) => {
    const w = await draft(h, expect, 'Tag day', chain([trigger(W.TRIGGERS.tagAdded, { tag: 'day' })], [reply({ publicReply: 'Thanks!' }), addTag('x')]));
    const text = refused(expect, await call(rest(h, 'Sam'), W.WorkflowPublish, { id: w.id }), 'invalid_input', 'publishing a comment step without a comment trigger');
    expect.ok(/comment/i.test(text), `the error says a comment step needs a comment trigger: ${text}`);
    expect.equal((await get(h, expect, w.id)).liveVersion, null, 'no version is made');
  },
} satisfies Bindings;
