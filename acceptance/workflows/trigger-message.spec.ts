// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, SEND_TOOLS, TEXTED_TOOLS, channelAccount, freshPhone, numberOf, sms as sendSms, textIn, texted } from '../_support/messaging.ts';
import { USER, W, ada, bob, cast, enrolled, notEnrolled, settle, skipped, sms, trigger } from '../_support/workflows.ts';
import { allEnrollments, handed, listening, quiet, refusedTrigger, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];

export const uses: BindingFile['uses'] = {
  'workflows.trigger.message.ac1': [...LISTEN, ...TEXTED_TOOLS],
  'workflows.trigger.message.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.message.ac3': ['workflows.create', 'workflows.get'],
  'workflows.trigger.message.ac4': [...LISTEN, ...TEXTED_TOOLS],
  'workflows.trigger.message.ac5': [...LISTEN, ...TEXTED_TOOLS, 'conversations.send'],
  'workflows.trigger.message.ac6': [...LISTEN, ...ACCOUNT_TOOLS, 'contacts.create'],
  'workflows.trigger.message.ac7': [...LISTEN, ...SEND_TOOLS, 'contacts.create', 'conversations.send'],
  'workflows.trigger.message.ac8': [...LISTEN, ...SEND_TOOLS, 'contacts.create', 'conversations.send'],
};

const MAIN = 'Acme main number';

export default {
  'workflows.trigger.message.ac1': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const wf = await listening(h, expect, 'Price question', trigger(T.messageReceived, { channel: 'sms', channelAccountId: main.id, match: { type: 'contains', phrase: 'price' } }));
    const a = await ada(h, expect, { phone: freshPhone() });
    const body = 'how much is the PRICE now';
    await texted(h, expect, a, body);
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her text');
    await handed(h, expect, e.id, [body], 'the message');
  },

  'workflows.trigger.message.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Price question', trigger(T.messageReceived, { channel: 'sms', match: { type: 'contains', phrase: 'price' } }));
  },

  'workflows.trigger.message.ac3': async ({ h, expect }) => {
    const text = await refusedTrigger(h, expect, 'Yes reply', trigger(T.messageReceived, { channel: 'sms', match: { type: 'exact', phrase: '' } }), 'definition.triggers.0.options');
    expect.ok(/empty|phrase/i.test(text), `the error says the phrase is empty, got ${text}`);
  },

  'workflows.trigger.message.ac4': async ({ h, expect }) => {
    await channelAccount(h, expect, MAIN);
    const wf = await listening(h, expect, 'Yes reply', trigger(T.messageReceived, { channel: 'sms', match: { type: 'exact', phrase: 'yes' } }));
    const a = await ada(h, expect, { phone: freshPhone() });
    const b = await bob(h, expect, { phone: freshPhone() });
    await texted(h, expect, a, 'yes please');
    await texted(h, expect, b, 'YES');
    await enrolled(h, expect, wf.id, b.id, 'Bob enrolled by YES');
    await notEnrolled(h, expect, wf.id, a.id, "Ada's 'yes please' is not an exact match");
  },

  'workflows.trigger.message.ac5': async ({ h, expect }) => {
    const main = await channelAccount(h, expect, MAIN);
    const reply = sms('Thanks for your message', main.id);
    const wf = await listening(h, expect, 'Any reply', trigger(T.messageReceived, { channel: 'sms' }), [reply]);
    const a = await ada(h, expect, { phone: freshPhone() });
    await texted(h, expect, a, 'STOP');
    const started = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by STOP');
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'her Enrollment to finish');
    skipped(expect, e, reply.id, ['opt'], 'the SMS back to Ada');
  },

  'workflows.trigger.message.ac6': async ({ h, expect }) => {
    await channelAccount(h, expect, 'Birch main number');
    const wf = await listening(h, expect, 'Any reply', trigger(T.messageReceived, { channel: 'sms' }));
    const before = (await allEnrollments(h, expect, wf.id)).length;
    const z = await cast(h, expect, 'Zygmunt', { phone: freshPhone() });
    if (!z.phone) throw new Error('Zygmunt has no phone');
    await textIn(h, expect, { from: z.phone, to: numberOf('Birch main number'), body: 'hello Birch' }, 'Zygmunt texts Birch main number');
    await quiet();
    expect.equal((await allEnrollments(h, expect, wf.id)).length, before, 'nothing is enrolled in Acme');
  },

  'workflows.trigger.message.ac7': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Contacted', trigger(T.userReplied));
    const a = await ada(h, expect, { phone: freshPhone() });
    const sent = await sendSms(h, expect, a.id, 'Hi Ada, happy to help');
    const e = await enrolled(h, expect, wf.id, a.id, "Ada enrolled by Sam's reply");
    await handed(h, expect, e.id, [sent.id], "Sam's reply");
    const text = JSON.stringify((await settle(h, expect, e.id, () => true)).log).toLowerCase() + JSON.stringify(e.startedBy);
    expect.ok(text.includes(h.world.user(USER).id) || text.includes('sam'), 'her log names Sam');
  },

  'workflows.trigger.message.ac8': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Text failed', trigger(T.messageFailed, { channel: 'sms' }));
    const phone = freshPhone();
    const a = await ada(h, expect, { phone });
    const mark = h.fakes.sms.sent.length;
    await sendSms(h, expect, a.id, 'Your order is ready');
    const captured = h.fakes.sms.sent.slice(mark).find((m) => m.to === phone);
    if (!captured) throw new Error('fake-sms captured no text to Ada');
    await fake(h, 'sms').report(captured.id, 'failed', { errorCode: '30007' });
    const e = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by the failed text');
    await handed(h, expect, e.id, ['30007'], 'the error code');
  },
} satisfies Bindings;
