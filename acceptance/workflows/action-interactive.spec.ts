// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Visitor } from '../_support/fakes-channels.ts';
import { CHANNEL_TOOLS, castAccount, entries, unique } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { VISITOR_TOOLS } from '../_support/visitor-chat.ts';
import { V, smsTo, textIn } from '../_support/messaging.ts';
import { ada, done, draft, enrol, get, key, live, manual, poll, refused, rest, settle, call, W, type Step } from '../_support/workflows.ts';
import { CORE, REFUSED, SENDING, addRefused, readyToText } from './helpers-actions-a.ts';
import { ident } from '../_support/steps.ts';

const WIDGET = 'Acme chat widget';

async function chatter(h: Harness, expect: Expect): Promise<{ visitor: Visitor; contactId: string; conversationId: string; accountId: string }> {
  const account = await castAccount(h, expect, WIDGET);
  const chat = fake(h, 'chat');
  const visitor = await chat.open(WIDGET);
  await chat.form(visitor, { email: ident(h, 'ada@example.com') });
  const body = unique('hello');
  await chat.write(visitor, body);
  const found = await poll(async () => {
    const list = await done(expect, rest(h, 'Sam'), V.ConversationList, { filter: { channelAccountId: account.id }, limit: 100 }, 'listing the chat conversations');
    for (const c of list.conversations) {
      if ((await entries(h, expect, c.id)).some((m) => m.direction === 'inbound' && m.body === body)) return c;
    }
    return null;
  }, 'the chat in the inbox');
  return { visitor, contactId: found.contactId, conversationId: found.id, accountId: account.id };
}

function menu(channel: 'live-chat' | 'sms', channelAccountId: string, waitMinutes = 60): Step {
  return {
    id: key('menu'),
    kind: 'interactive',
    channel,
    channelAccountId,
    body: 'How can we help?',
    choices: ['Book a call', 'Pricing'],
    waitMinutes,
    branches: [
      { id: 'book', name: 'Book a call', next: null },
      { id: 'pricing', name: 'Pricing', next: null },
      { id: 'no-answer', next: null },
    ],
  };
}

const waiting = (e: { waitingOn: { kind: string } | null }) => e.waitingOn?.kind === 'event';
const done_ = (e: { status: string }) => e.status !== 'active';

const TOOLS = [...CORE, ...CHANNEL_TOOLS, ...VISITOR_TOOLS];

export const uses: BindingFile['uses'] = {
  'workflows.action.interactive.ac1': TOOLS,
  'workflows.action.interactive.ac2': [...REFUSED, ...CHANNEL_TOOLS],
  'workflows.action.interactive.ac3': [...REFUSED, ...CHANNEL_TOOLS],
  'workflows.action.interactive.ac4': TOOLS,
  'workflows.action.interactive.ac5': TOOLS,
  'workflows.action.interactive.ac6': [...SENDING],
};

export default {
  'workflows.action.interactive.ac1': async ({ h, expect }) => {
    const { visitor, contactId, conversationId, accountId } = await chatter(h, expect);
    const step = menu('live-chat', accountId);
    const w = await live(h, expect, 'Chat menu', manual([step]));
    const started = await enrol(h, expect, w.id, contactId);
    await settle(h, expect, started.id, waiting, 'the step to wait for a choice');
    await fake(h, 'chat').tap(visitor, 'Pricing');
    const e = await settle(h, expect, started.id, done_, 'the choice to be taken');
    expect.equal(e.log.filter((l) => l.stepId === step.id).at(-1)?.branch, 'pricing', "Ada takes the 'Pricing' branch");
    expect.ok((await entries(h, expect, conversationId)).some((m) => m.direction === 'inbound' && m.body === 'Pricing'), 'her choice shows in her conversation');
  },

  'workflows.action.interactive.ac2': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WIDGET);
    await addRefused(h, expect, 'Chat menu', menu('live-chat', account.id));
  },

  'workflows.action.interactive.ac3': async ({ h, expect }) => {
    const account = await castAccount(h, expect, WIDGET);
    const w = await draft(h, expect, 'Chat menu', manual([]));
    const crowded: Step = { ...menu('live-chat', account.id), choices: Array.from({ length: 20 }, (_, i) => `Choice ${i + 1}`) };
    const text = refused(expect, await call(rest(h, 'Sam'), W.WorkflowUpdate, { id: w.id, definition: manual([crowded]) }), 'invalid_input', 'more buttons than live chat shows', 'definition.steps.0');
    expect.ok(/\d/.test(text), `the error gives the Channel's limit: ${text}`);
    expect.equal((await get(h, expect, w.id)).revision, w.revision, 'nothing changes');
  },

  'workflows.action.interactive.ac4': async ({ h, expect }) => {
    const { contactId, accountId } = await chatter(h, expect);
    const step = menu('live-chat', accountId, 1);
    const w = await live(h, expect, 'Chat menu', manual([step]));
    const started = await enrol(h, expect, w.id, contactId);
    const e = await settle(h, expect, started.id, done_, 'the wait for a choice to run out', 'Sam', 180_000);
    expect.equal(e.log.filter((l) => l.stepId === step.id).at(-1)?.branch, 'no-answer', "Ada takes the 'no answer' branch");
  },

  'workflows.action.interactive.ac5': async ({ h, expect }) => {
    const { visitor, contactId, accountId } = await chatter(h, expect);
    const step = menu('live-chat', accountId);
    const w = await live(h, expect, 'Chat menu', manual([step]));
    const started = await enrol(h, expect, w.id, contactId);
    await settle(h, expect, started.id, waiting, 'the step to wait for a choice');
    await fake(h, 'chat').write(visitor, 'pricing');
    const e = await settle(h, expect, started.id, done_, 'the typed choice to be taken');
    expect.equal(e.log.filter((l) => l.stepId === step.id).at(-1)?.branch, 'pricing', "typing 'pricing' takes the 'Pricing' branch");
  },

  'workflows.action.interactive.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await readyToText(h, expect, a);
    const step = menu('sms', main.id);
    const w = await live(h, expect, 'Chat menu', manual([step]));
    const mark = h.fakes.sms.sent.length;
    const started = await enrol(h, expect, w.id, a.id);
    await settle(h, expect, started.id, waiting, 'the step to wait for a choice');
    const sent = smsTo(h, mark, ident(h, '+12025550143')).map((m) => m.body).join('\n');
    expect.ok(sent.includes('1 Book a call') && sent.includes('2 Pricing'), `the SMS lists '1 Book a call' and '2 Pricing': ${sent}`);
    await textIn(h, expect, { from: ident(h, '+12025550143'), body: '2' }, 'Ada replies 2');
    const e = await settle(h, expect, started.id, done_, 'the numbered choice to be taken');
    expect.equal(e.log.filter((l) => l.stepId === step.id).at(-1)?.branch, 'pricing', "replying '2' takes the 'Pricing' branch");
  },
} satisfies Bindings;
