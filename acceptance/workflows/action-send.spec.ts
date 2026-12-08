// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, sender, unsubscribeToken } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { TEXTED_TOOLS, V, asWritten, channelAccount, freshPhone, smsTo, texted, waitFor } from '../_support/messaging.ts';
import { ADMIN, MISSING, W, addTag, ada, approve, bob, call, cast, done, draft, email, field, get, key, live, manual, refused, rest, run, settle, skipped, sms, stepLog } from '../_support/workflows.ts';
import { poll, ident } from '../_support/steps.ts';
import { LIMITED_TOOLS, limitedLive, waitingAbout } from './helpers-limits.ts';
import { ATTENTION, CORE, SENDING, UNDO, byWorkflow, consent, movedToRoleWithout, readyToText, undo } from './helpers-actions-a.ts';

export const uses: BindingFile['uses'] = {
  'workflows.action.send.ac6': [...CORE, ...SENDER_TOOLS, ...LIMITED_TOOLS, 'custom-fields.list', 'custom-fields.create'],
  'workflows.action.send.ac1': [...SENDING],
  'workflows.action.send.ac2': [...SENDING, ...ATTENTION],
  'workflows.action.send.ac3': [...SENDING, ...TEXTED_TOOLS, 'records.tags.add'],
  'workflows.action.send.ac4': [...CORE, ...SENDER_TOOLS, 'records.tags.add', 'consent.record'],
  'workflows.action.send.ac5': [...CORE, ...SENDER_TOOLS, ...MARKETING_TOOLS, 'email-templates.create', 'consent.record'],
  'workflows.action.send.ac7': [...SENDING],
  'workflows.action.send.ac8': [...SENDING, ...UNDO, 'conversations.messages.get'],
};

export const pending: BindingFile['pending'] = {
};

export default {
  'workflows.action.send.ac6': async ({ h, expect }) => {
    const from = await sender(h, expect, CAST_SENDER);
    const other = await field(h, expect, 'Other email');
    const elsewhere = `ada.elsewhere-${key('m')}@example.net`;
    const a = await ada(h, expect, { fields: { [other.key]: elsewhere } });
    const mail: Parameters<typeof manual>[0][number] = { ...email('Your price list', 'Here it is', from.address), address: `{{record.fields.${other.key}}}` };
    const { workflow } = await limitedLive(h, expect, 'Price list', manual([mail]));
    const mark = fake(h, 'email').sent.length;
    const e = await run(h, expect, workflow.id, a.id);
    expect.equal(e.waitingOn?.kind, 'approval', `Ada waits at the email step for a person, got ${JSON.stringify({ status: e.status, waitingOn: e.waitingOn, log: e.log.at(-1) })}`);
    const ids = await waitingAbout(h, expect, [elsewhere]);
    expect.equal(ids.length, 1, 'the send waits in the Approvals list, naming the address');
    expect.equal(mailTo(h, mark, elsewhere).length, 0, 'nothing goes out meanwhile');
    await approve(h, expect, ids[0] ?? '', ADMIN);
    await settle(h, expect, e.id, (x) => x.status !== 'active', 'the Enrollment after the approval');
    expect.equal(mailTo(h, mark, elsewhere).length, 1, 'the email goes once a person approves');
  },

  'workflows.action.send.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await readyToText(h, expect, a);
    const step = sms('Hi {{record.firstName}}', main.id);
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = h.fakes.sms.sent.length;
    const e = await run(h, expect, w.id, a.id);
    expect.equal(e.status, 'finished', 'the Enrollment finishes');
    expect.equal(stepLog(expect, e, step.id, 'the SMS step').outcome, 'done', 'the SMS step is done');
    const sent = smsTo(h, mark, ident(h, '+12025550143'));
    expect.equal(sent.map((m) => asWritten(m.body, { first: true })), ['Hi Ada'], 'fake-sms captures one SMS "Hi Ada" to +12025550143');
    const { message } = await waitFor(h, expect, a.id, (m) => m.direction === 'outbound' && asWritten(m.body, { first: true }) === 'Hi Ada', "the SMS in Ada's conversation");
    await byWorkflow(h, expect, [a.id, message.id], w.id, 'Sam', 'the send');
  },

  'workflows.action.send.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect, { phone: freshPhone() });
    const main = await readyToText(h, expect, a);
    const step = sms('Hi {{record.firstName}}', main.id);
    const w = await live(h, expect, 'Welcome series', manual([step]));
    const mark = h.fakes.sms.sent.length;
    await movedToRoleWithout(h, 'conversations', 'send', async () => {
      const e = await run(h, expect, w.id, a.id);
      expect.equal(stepLog(expect, e, step.id, 'the SMS step').outcome, 'done', 'the SMS step runs under the Role Sam had when publishing');
      await poll(async () => smsTo(h, mark, a.phone ?? '')[0] ?? null, 'the SMS reaching Ada');
    });
  },

  'workflows.action.send.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect, { phone: freshPhone() });
    const main = await readyToText(h, expect, a);
    await texted(h, expect, a, 'STOP');
    const text = sms('Spring offer for {{record.firstName}}', main.id);
    const after = addTag('after-send');
    const w = await live(h, expect, 'Welcome series', manual([text, after]), { type: 'marketing' });
    const mark = h.fakes.sms.sent.length;
    const e = await run(h, expect, w.id, a.id);
    skipped(expect, e, text.id, ['opt'], 'the marketing SMS to Ada, who replied STOP');
    expect.equal(smsTo(h, mark, a.phone ?? '').length, 0, 'no SMS reaches the provider');
    expect.equal(stepLog(expect, e, after.id, 'the next step').outcome, 'done', 'Ada goes on to the next step');
  },

  'workflows.action.send.ac4': async ({ h, expect }) => {
    const adaL = await cast(h, expect, 'Ada L.');
    const from = await sender(h, expect);
    const mail = email('Welcome', 'Hello {{record.firstName}}', from.address);
    const after = addTag('after-email');
    const w = await live(h, expect, 'Welcome series', manual([mail, after]));
    const e = await run(h, expect, w.id, adaL.id);
    skipped(expect, e, mail.id, ['email'], 'the email step for Ada L., who has no email');
    expect.ok((stepLog(expect, e, mail.id, 'the email step').reason ?? '').toLowerCase().includes('no email address'), "the reason is 'no email address'");
    expect.equal(stepLog(expect, e, after.id, 'the next step').outcome, 'done', 'she goes on to the next step');
  },

  'workflows.action.send.ac5': async ({ h, expect }) => {
    const b = await bob(h, expect);
    const from = await sender(h, expect, CAST_SENDER);
    await marketingReady(h, expect);
    await consent(h, expect, b.id, { email: ident(h, 'bob@example.com') }, 'email');
    const template = expect.done<{ id: string }>(
      await rest(h, ADMIN).call('email-templates.create', { name: `Welcome ${key('t')}`, subject: 'Welcome', document: [{ type: 'text', props: { text: 'Welcome to Acme, {{contact.firstName}}' } }] }),
      "creating the email template 'Welcome'",
    );
    const step = { id: key('email'), kind: 'send', channel: 'email', from: from.address, emailTemplateId: template.id } as const;
    const w = await live(h, expect, 'Welcome series', manual([step]), { type: 'marketing' });
    const mark = fake(h, 'email').sent.length;
    const e = await run(h, expect, w.id, b.id);
    const logged = stepLog(expect, e, step.id, 'the template step');
    expect.equal(logged.outcome, 'done', `the email step is done (${JSON.stringify(logged)})`);
    const mails = mailTo(h, mark, ident(h, 'bob@example.com'));
    expect.equal(mails.length, 1, 'fake-email captures one email to bob@example.com');
    const first = mails[0];
    if (first) unsubscribeToken(expect, first);
  },

  'workflows.action.send.ac7': async ({ h, expect }) => {
    const birch = await channelAccount(h, expect, 'Birch main number');
    const attempt = async (channelAccountId: string) => {
      const w = await draft(h, expect, 'Birch sender', undefined, { who: ADMIN });
      const saved = await call(rest(h, ADMIN), W.WorkflowUpdate, { id: w.id, definition: manual([sms('Hi', channelAccountId)]) });
      const outcome = saved.ok ? await call(rest(h, ADMIN), W.WorkflowPublish, { id: w.id }) : saved;
      const after = await get(h, expect, w.id, ADMIN);
      return { outcome, live: after.liveVersion };
    };
    const theirs = await attempt(birch.id);
    const nobody = await attempt(MISSING);
    refused(expect, theirs.outcome, 'not_found', "a draft naming Birch's number as its sender");
    refused(expect, nobody.outcome, 'not_found', 'a draft naming a number that does not exist');
    expect.equal(theirs.live, null, 'no version is made');
  },

  'workflows.action.send.ac8': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const main = await readyToText(h, expect, a);
    const w = await live(h, expect, 'Welcome series', manual([sms('Hi {{record.firstName}}', main.id)]));
    await run(h, expect, w.id, a.id);
    const { message } = await waitFor(h, expect, a.id, (m) => m.direction === 'outbound' && asWritten(m.body, { first: true }) === 'Hi Ada', 'the SMS the workflow sent');
    const entry = await byWorkflow(h, expect, [a.id, message.id], w.id, null, 'the send');
    const text = refused(expect, await undo(h, entry.id), 'invalid_input', 'undoing a sent SMS', 'entryId');
    expect.ok(/cannot be undone|sent/i.test(text), `the message says a sent message cannot be undone: ${text}`);
    const still = await done(expect, rest(h, 'Sam'), V.MessageGet, { id: message.id }, 'reading the SMS again');
    expect.equal(still.direction, 'outbound', 'the SMS is still there');
  },
} satisfies Bindings;
