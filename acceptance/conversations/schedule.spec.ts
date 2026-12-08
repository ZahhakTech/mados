// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { KIM, TEXTED_TOOLS, USER, V, asWritten, entriesOf, fresh, texted, without } from '../_support/messaging.ts';
import { call, done, forbidden, mentions, poll, refused, rest, staff, withRole } from '../_support/steps.ts';
import { talker } from './people.ts';

const HOUR = 3_600_000;
const inAnHour = (at: string, ms = HOUR) => new Date(Date.parse(at) + ms).toISOString();

async function advance(h: Harness, ms: number): Promise<void> {
  if (!h.engine) throw new Error('the harness has no clock to move');
  await h.engine.advance(ms);
}

export const uses: BindingFile['uses'] = {
  'conversations.schedule.ac1': [...TEXTED_TOOLS, 'conversations.get'],
  'conversations.schedule.ac3': [...TEXTED_TOOLS],
  'conversations.schedule.ac5': [...TEXTED_TOOLS, 'conversations.messages.get'],
  'conversations.schedule.ac6': [...TEXTED_TOOLS],
  'conversations.schedule.ac2': [...TEXTED_TOOLS, 'conversations.messages.get'],
  'conversations.schedule.ac4': [...TEXTED_TOOLS, 'conversations.messages.get'],
  'conversations.schedule.ac7': [...TEXTED_TOOLS, 'conversations.messages.get'],
};

export default {
  'conversations.schedule.ac1': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const body = fresh('Thanks Ada, I will check and');
    const saved = await done(expect, rest(h, USER), V.DraftSave, { conversationId: conversation.id, body }, 'Sam types a reply and leaves it');
    expect.equal(saved.body, body, 'the draft is saved');
    for (const d of staff(h, USER)) {
      const seen = await done(expect, d, V.ConversationGet, { id: conversation.id, markRead: false }, `Sam opens Ada's conversation over ${d.surface}`);
      expect.equal(seen.draft?.body, body, `Sam's draft is there over ${d.surface}`);
    }
    const kim = await done(expect, rest(h, KIM), V.ConversationGet, { id: conversation.id, markRead: false }, 'Kim opens the conversation');
    expect.equal(kim.draft, null, 'Kim does not see it');
  },
  'conversations.schedule.ac3': async ({ h, expect }) => {
    const { conversation } = await talker(h, expect);
    const body = fresh('Reminder');
    const outcome = await call(rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body, scheduledAt: new Date(Date.now() - 3_600_000).toISOString() });
    mentions(expect, refused(expect, outcome, 'invalid_input', 'scheduling an SMS for an hour ago', 'scheduledAt'), ['future'], 'the error says the time must be in the future');
    expect.ok(!(await entriesOf(h, expect, conversation.id)).some((m) => m.body === body), 'nothing is scheduled');
  },
  'conversations.schedule.ac5': async ({ h, expect }) => {
    const { contact, conversation, message } = await talker(h, expect);
    const sam = rest(h, USER);
    const mark = h.fakes.sms.sent.length;
    const scheduled = await done(expect, sam, V.Send, { conversationId: conversation.id, channel: 'sms', body: fresh('See you at 9'), scheduledAt: inAnHour(message.at) }, 'scheduling an SMS for later');
    expect.equal(scheduled.status, 'scheduled', 'it shows as scheduled');
    const cancelled = await done(expect, sam, V.ScheduledCancel, { messageId: scheduled.id }, 'cancelling it before it goes');
    expect.equal(cancelled.status, 'cancelled', 'it shows as cancelled');
    expect.equal((await done(expect, sam, V.MessageGet, { id: scheduled.id }, 'reading it back')).status, 'cancelled', 'and stays cancelled');
    expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === contact.phone).length, 0, 'nothing is sent');
  },
  'conversations.schedule.ac6': async ({ h, expect }) => {
    const { conversation, message } = await talker(h, expect);
    const body = fresh('Later');
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body, scheduledAt: inAnHour(message.at) }), 'scheduling without send in Conversations');
    });
    expect.ok(!(await entriesOf(h, expect, conversation.id)).some((m) => m.body === body), 'nothing is scheduled');
  },

  'conversations.schedule.ac2': async ({ h, expect }) => {
    const { contact, conversation, message } = await talker(h, expect);
    const mark = h.fakes.sms.sent.length;
    const body = fresh('See you tomorrow at 9');
    const scheduled = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body, scheduledAt: inAnHour(message.at, 24 * HOUR) }, 'scheduling an SMS for tomorrow');
    expect.equal(scheduled.status, 'scheduled', 'it shows as scheduled');
    const sentTo = () => h.fakes.sms.sent.slice(mark).filter((m) => m.to === contact.phone && asWritten(m.body, { first: true }) === body);
    await advance(h, 23 * HOUR);
    expect.equal(sentTo().length, 0, 'the fake SMS provider has nothing an hour before');
    await advance(h, HOUR + 60_000);
    await poll(async () => sentTo()[0] ?? null, 'the SMS at its time');
    expect.equal(sentTo().length, 1, 'the fake SMS provider receives it at its time');
  },
  'conversations.schedule.ac4': async ({ h, expect }) => {
    const { contact, conversation, message } = await talker(h, expect);
    const mark = h.fakes.sms.sent.length;
    const body = fresh('Your 9am reminder');
    const scheduled = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'sms', body, scheduledAt: inAnHour(message.at) }, 'scheduling an SMS for an hour from now');
    await texted(h, expect, contact, 'STOP');
    await advance(h, HOUR + 60_000);
    const gone = await poll(async () => {
      const m = await done(expect, rest(h, USER), V.MessageGet, { id: scheduled.id }, 'reading the scheduled SMS');
      return m.status === 'scheduled' || m.status === 'queued' ? null : m;
    }, 'the SMS to reach its time');
    expect.equal(gone.status, 'blocked', 'at its time the SMS is blocked');
    mentions(expect, gone.statusDetail ?? '', ['START'], 'with the opt-out reason');
    expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === contact.phone && (m.body === body || m.body.startsWith(`${body}\n`))).length, 0, 'and it is not sent');
  },
  'conversations.schedule.ac7': async ({ h, expect }) => {
    const { contact, conversation, message } = await talker(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' });
    const mark = h.fakes.sms.sent.length;
    const body = fresh('A 9am note from your assistant');
    const scheduled = await done(expect, assistant.driver('mcp'), V.Send, { conversationId: conversation.id, channel: 'sms', body, scheduledAt: inAnHour(message.at) }, 'the assistant schedules an SMS to Ada');
    h.grants.update(assistant.grant.id, { revoked: true });
    await advance(h, HOUR + 60_000);
    const gone = await poll(async () => {
      const m = await done(expect, rest(h, USER), V.MessageGet, { id: scheduled.id }, 'reading the scheduled SMS');
      return m.status === 'scheduled' || m.status === 'queued' ? null : m;
    }, 'the SMS to reach its time');
    expect.equal(gone.status, 'cancelled', 'it shows as cancelled');
    mentions(expect, gone.statusDetail ?? '', ['Grant'], 'because the Grant was revoked');
    expect.equal(h.fakes.sms.sent.slice(mark).filter((m) => m.to === contact.phone && (m.body === body || m.body.startsWith(`${body}\n`))).length, 0, 'the SMS is not sent');
  },
} satisfies Bindings;
