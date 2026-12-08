// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { RECONNECT_TOOLS, ago, attention, castAccount, reconnect, unique } from '../_support/channels.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, entriesOf } from '../_support/messaging.ts';
import { BIRCH_ADMIN, OWNER, ada, done, rest, ident } from '../_support/steps.ts';
import { visitorChat } from '../_support/visitor-chat.ts';
import { W, addTag, enrol, enrolled, key, live, manual, run, settle, skipped, stepLog, trigger, type Step } from '../_support/workflows.ts';
import { CORE, REFUSED, addRefused } from '../workflows/helpers-actions-a.ts';
import { LISTEN_TOOLS, allEnrollments, handed, listening, quiet, refusedTrigger, viewOnlyAddsTrigger } from '../workflows/helpers-triggers.ts';
import { BUSINESS_APP_TOOLS, SIX_TOOLS, TG, TT, WA, WRITE_TOOLS, businessAppNumber, chatIn, networkIn, person, recover, sentTo, writeOnEvery } from './helpers.ts';

const T = W.TRIGGERS;
const INFO = { type: 'informational:service' } as const;
const LISTEN = [...LISTEN_TOOLS];
const RUN = [...CORE, ...WRITE_TOOLS];

const runs = (h: Harness, expect: Expect, name: string, steps: Step[]) => live(h, expect, name, manual(steps), INFO);
const sendOn = (channel: string, channelAccountId: string, body: string): Step => ({ id: key(channel.slice(0, 2)), kind: 'send', channel, channelAccountId, body });

async function startedBy(h: Harness, expect: Expect, workflowId: string, body: string, who = 'Sam', subAccount = 'Acme'): Promise<number> {
  let n = 0;
  for (const e of await allEnrollments(h, expect, workflowId, who, subAccount)) {
    const got = await done(expect, rest(h, who, subAccount), W.EnrollmentGet, { id: e.id }, 'reading the Enrollment');
    if (JSON.stringify({ log: got.log, startedBy: got.startedBy }).includes(body)) n++;
  }
  return n;
}

export const uses: BindingFile['uses'] = {
  'channels.workflow-trigger.ac1': [...LISTEN, ...SIX_TOOLS],
  'channels.workflow-trigger.ac2': [...LISTEN, ...WRITE_TOOLS],
  'channels.workflow-trigger.ac3': [...LISTEN, ...WRITE_TOOLS],
  'channels.workflow-trigger.ac4': [...LISTEN, ...WRITE_TOOLS],
  'channels.workflow-trigger.ac5': ['workflows.create', 'workflows.get', 'workflows.update', ...WRITE_TOOLS],
  'channels.workflow-trigger.ac6': ['workflows.create', 'workflows.get', 'workflows.update', ...WRITE_TOOLS],
  'channels.workflow-trigger.ac7': [...LISTEN, ...WRITE_TOOLS],
  'channels.workflow-trigger.ac8': [...LISTEN, ...WRITE_TOOLS, ...BUSINESS_APP_TOOLS, 'contacts.create'],
  'channels.workflow-send.ac1': [...RUN, 'conversations.send'],
  'channels.workflow-send.ac2': [...RUN, 'conversations.send'],
  'channels.workflow-send.ac3': [...RUN, ...SIX_TOOLS, 'conversations.send'],
  'channels.workflow-send.ac4': [...RUN, 'conversations.send'],
  'channels.workflow-send.ac5': [...RUN, 'conversations.send', 'contacts.create'],
  'channels.workflow-send.ac6': [...REFUSED, ...WRITE_TOOLS],
  'channels.workflow-send.ac7': [...RUN, ...RECONNECT_TOOLS, 'conversations.send', 'needs-attention.list'],
  'channels.workflow-send.ac8': [...RUN, 'conversations.send'],
  'channels.workflow-send.ac9': [...RUN, 'conversations.send', 'workflows.enrol'],
};

export default {
  'channels.workflow-trigger.ac1': async ({ h, expect }) => {
    for (const name of [WA, 'Acme Facebook page', 'Acme Instagram', TG, TT, 'Acme chat widget']) await castAccount(h, expect, name);
    const w = await listening(h, expect, 'Any channel', trigger(T.messageReceived, {}));
    const wrote = await writeOnEvery(h, expect);
    for (const one of wrote) {
      const e = await poll2(h, expect, w.id, one.conversation.contactId, `the ${one.channel} message to enrol`);
      await handed(h, expect, e, [one.body, one.channel], `the ${one.channel} Enrollment`);
    }
  },

  'channels.workflow-trigger.ac2': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, TG);
    const w = await listening(h, expect, 'Telegram only', trigger(T.messageReceived, { channel: 'telegram', channelAccountId: bot.id }));
    const onWhatsApp = await networkIn(h, expect, 'whatsapp', WA);
    const onTelegram = await networkIn(h, expect, 'telegram', TG);
    await poll2(h, expect, w.id, onTelegram.conversation.contactId, 'the Telegram message to enrol');
    await quiet(3_000);
    expect.equal(await startedBy(h, expect, w.id, onWhatsApp.body), 0, 'the WhatsApp message starts nothing');
    expect.equal(await startedBy(h, expect, w.id, onTelegram.body), 1, 'one Enrollment starts, from the Telegram message');
  },

  'channels.workflow-trigger.ac3': async ({ h, expect }) => {
    const tiktok = await castAccount(h, expect, TT);
    const comments = await listening(h, expect, 'TikTok comment', trigger(T.socialComment, { channelAccountId: tiktok.id }));
    const messages = await listening(h, expect, 'TikTok message', trigger(T.messageReceived, { channel: 'tiktok', channelAccountId: tiktok.id }));
    const who = person('tiktok');
    const comment = await networkIn(h, expect, 'tiktok', TT, { from: who, body: unique('love this video'), kind: 'comment', postId: 'video-spring' });
    const dm = await networkIn(h, expect, 'tiktok', TT, { from: who, body: unique('do you ship to Lyon') });
    await poll2(h, expect, comments.id, comment.conversation.contactId, 'the comment to start TikTok comment');
    await poll2(h, expect, messages.id, dm.conversation.contactId, 'the message to start TikTok message');
    await quiet(3_000);
    expect.equal([await startedBy(h, expect, comments.id, comment.body), await startedBy(h, expect, comments.id, dm.body)], [1, 0], "'TikTok comment' enrols once, for the comment");
    expect.equal([await startedBy(h, expect, messages.id, dm.body), await startedBy(h, expect, messages.id, comment.body)], [1, 0], "'TikTok message' enrols once, for the message");
  },

  'channels.workflow-trigger.ac4': async ({ h, expect }) => {
    await castAccount(h, expect, WA);
    const w = await listening(h, expect, 'Any channel', trigger(T.messageReceived, {}));
    const one = await networkIn(h, expect, 'whatsapp', WA, { times: 3 });
    await poll2(h, expect, w.id, one.conversation.contactId, 'the message to enrol');
    await quiet(3_000);
    expect.equal(await startedBy(h, expect, w.id, one.body), 1, 'one Enrollment starts');
  },

  'channels.workflow-trigger.ac5': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, TG);
    await viewOnlyAddsTrigger(h, expect, 'Telegram only', trigger(T.messageReceived, { channel: 'telegram', channelAccountId: bot.id }));
  },

  'channels.workflow-trigger.ac6': async ({ h, expect }) => {
    const bot = await castAccount(h, expect, TG);
    const text = await refusedTrigger(h, expect, 'Telegram only', trigger(T.messageReceived, { channel: 'whatsapp', channelAccountId: bot.id }), 'definition.triggers.0');
    expect.ok(/whatsapp|channel/i.test(text), `the error says that Channel account is not on WhatsApp, got ${text}`);
  },

  'channels.workflow-trigger.ac7': async ({ h, expect }) => {
    await castAccount(h, expect, TG);
    const w = await listening(h, expect, 'Any channel', trigger(T.messageReceived, {}), undefined, { who: BIRCH_ADMIN, subAccount: 'Birch' });
    const one = await networkIn(h, expect, 'telegram', TG);
    await quiet(3_000);
    expect.equal(await startedBy(h, expect, w.id, one.body, BIRCH_ADMIN, 'Birch'), 0, 'nothing is enrolled in Birch');
  },

  'channels.workflow-trigger.ac8': async ({ h, expect }) => {
    await businessAppNumber(h, expect);
    const a = await ada(h, expect);
    const w = await listening(h, expect, 'Any channel', trigger(T.messageReceived, {}));
    const wrote = await networkIn(h, expect, 'whatsapp', WA, { from: ident(h, '+12025550143'), name: 'Ada Lovelace', body: unique('Is my table booked?') });
    await poll2(h, expect, w.id, a.id, "Ada's own message to enrol her");
    const answer = unique('Yes, see you at eight');
    const echoed = await fake(h, 'whatsapp').echo({ account: WA, to: ident(h, '+12025550143'), body: answer });
    expect.ok(echoed.status >= 200 && echoed.status < 300, `the API accepted the business app's answer (status ${echoed.status})`);
    await quiet(3_000);
    expect.ok((await entriesOf(h, expect, wrote.conversation.id)).some((m) => m.body === answer), "the owner's answer reached Ada's conversation");
    expect.equal(await startedBy(h, expect, w.id, answer), 0, 'no Enrollment starts from that answer');
  },

  'channels.workflow-send.ac1': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'telegram', TG, { body: unique('/start') });
    const body = unique('Your booking is confirmed');
    const step = sendOn('telegram', wrote.account.id, body);
    const w = await runs(h, expect, 'Welcome series', [step]);
    const before = fake(h, 'telegram').sent.length;
    const e = await run(h, expect, w.id, wrote.conversation.contactId);
    expect.equal(stepLog(expect, e, step.id, 'the Telegram step').outcome, 'done', 'the Telegram step is done');
    expect.equal(fake(h, 'telegram').sent.slice(before).filter((s) => s.to === wrote.from).map((s) => s.body), [body], 'the fake Telegram provider receives the message once');
    expect.ok((await entriesOf(h, expect, wrote.conversation.id)).some((m) => m.direction === 'outbound' && m.body === body), 'it shows in the conversation');
  },

  'channels.workflow-send.ac2': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'tiktok', TT, { at: ago(1) });
    const body = unique('Thanks for your message');
    const step = sendOn('tiktok', wrote.account.id, body);
    const w = await runs(h, expect, 'Welcome series', [step]);
    const before = fake(h, 'tiktok').sent.length;
    const e = await run(h, expect, w.id, wrote.conversation.contactId);
    expect.equal(stepLog(expect, e, step.id, 'the TikTok step').outcome, 'done', 'the TikTok step is done');
    expect.equal(fake(h, 'tiktok').sent.slice(before).filter((s) => s.to === wrote.from).map((s) => s.body), [body], 'the fake TikTok provider receives the message once');
  },

  'channels.workflow-send.ac3': async ({ h, expect }) => {
    const wrote = await chatIn(h, expect, unique('can I change my order'));
    const body = unique('A person will answer shortly');
    const step = sendOn('live-chat', wrote.account.id, body);
    const w = await runs(h, expect, 'Welcome series', [step]);
    const e = await run(h, expect, w.id, wrote.conversation.contactId);
    expect.equal(stepLog(expect, e, step.id, 'the live chat step').outcome, 'done', 'the live chat step is done');
    const shown = await visitorChat(h).shown(wrote.visitor);
    expect.ok(shown.messages.some((m) => m.from === 'staff' && m.body === body), 'the widget shows the message');
  },

  'channels.workflow-send.ac4': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'tiktok', TT, { at: ago(24 * 30) });
    const step = sendOn('tiktok', wrote.account.id, unique('Are you still interested?'));
    const w = await runs(h, expect, 'Welcome series', [step]);
    const before = fake(h, 'tiktok').sent.length;
    const e = await run(h, expect, w.id, wrote.conversation.contactId);
    skipped(expect, e, step.id, ['window'], 'a TikTok step after the reply window');
    expect.equal(fake(h, 'tiktok').sent.length, before, 'nothing is sent');
  },

  'channels.workflow-send.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const bot = await castAccount(h, expect, TG);
    const step = sendOn('telegram', bot.id, unique('Hello from Acme'));
    const w = await runs(h, expect, 'Welcome series', [step]);
    const before = fake(h, 'telegram').sent.length;
    const e = await run(h, expect, w.id, a.id);
    skipped(expect, e, step.id, ['start'], 'a Telegram step for Ada, who never started a chat with the bot');
    expect.equal(fake(h, 'telegram').sent.length, before, 'nothing is sent');
  },

  'channels.workflow-send.ac6': async ({ h, expect }) => {
    const account = await castAccount(h, expect, TT);
    await addRefused(h, expect, 'Welcome series', sendOn('tiktok', account.id, 'Hello'));
  },

  'channels.workflow-send.ac7': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'telegram', TG, { body: unique('/start') });
    const step = sendOn('telegram', wrote.account.id, unique('We are open today'));
    const w = await runs(h, expect, 'Welcome series', [step]);
    try {
      await done(expect, rest(h, OWNER), V.ChannelAccountDisconnect, { id: wrote.account.id }, 'disconnecting Acme Telegram bot');
      const before = fake(h, 'telegram').sent.length;
      const e = await run(h, expect, w.id, wrote.conversation.contactId);
      skipped(expect, e, step.id, ['disconnected'], 'a Telegram step on a disconnected bot');
      expect.equal(fake(h, 'telegram').sent.length, before, 'nothing is sent');
      await attention(h, expect, [TG], 'Needs attention names Acme Telegram bot');
    } finally {
      await reconnect(h, expect, TG);
    }
  },

  'channels.workflow-send.ac8': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'telegram', TG, { body: unique('/start') });
    fake(h, 'telegram').block(wrote.from, TG);
    const step = sendOn('telegram', wrote.account.id, unique('Your table is ready'));
    const tag = addTag(`after telegram ${key('t')}`);
    const w = await runs(h, expect, 'Welcome series', [step, tag]);
    const e = await run(h, expect, w.id, wrote.conversation.contactId);
    const entry = stepLog(expect, e, step.id, 'the Telegram step');
    expect.equal(entry.outcome, 'failed', 'the Telegram step fails');
    expect.ok(/block/i.test(entry.reason ?? ''), `it fails with the network's reason, got ${entry.reason}`);
    expect.equal(stepLog(expect, e, tag.id, 'the tag step').outcome, 'done', 'the tag step still runs');
    await quiet(2_000);
    expect.equal(fake(h, 'telegram').refused.filter((r) => r.to === wrote.from).length, 1, 'it is not tried again');
  },
  'channels.workflow-send.ac9': async ({ h, expect }) => {
    const wrote = await networkIn(h, expect, 'whatsapp', WA, { at: ago(1) });
    const body = unique('Welcome to Acme');
    const step = sendOn('whatsapp', wrote.account.id, body);
    const w = await runs(h, expect, 'Welcome series', [step]);
    const before = fake(h, 'whatsapp').sent.length;
    fake(h, 'whatsapp').behaveNext('crash-after-accept');
    const started = await enrol(h, expect, w.id, wrote.conversation.contactId);
    await recover(h);
    const e = await settle(h, expect, started.id);
    expect.equal(sentTo(h, 'whatsapp', before, wrote.from).filter((s) => s.body === body).length, 1, 'Ada has exactly one message');
    const after = await done(expect, rest(h, USER), W.EnrollmentGet, { id: e.id }, 'reading the Enrollment');
    expect.equal(after.log.filter((l) => l.stepId === step.id).length, 1, 'her Enrollment moves past the step once');
    expect.equal(stepLog(expect, after, step.id, 'the WhatsApp step').outcome, 'done', 'the step is done');
  },
} satisfies Bindings;

async function poll2(h: Harness, expect: Expect, workflowId: string, contactId: string, what: string): Promise<string> {
  return (await enrolled(h, expect, workflowId, contactId, what)).id;
}
