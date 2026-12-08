// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { CAST_SENDER, MAILBOX_TOOLS, SAM_MAILBOX, SENDER_TOOLS, mailToSam, mailbox, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { KIM, READ_TOOLS, TEXTED_TOOLS, USER, V, entriesOf, fresh, texted, waitFor, without } from '../_support/messaging.ts';
import { BIRCH_ADMIN, PDF, ada, call, cast, done, forbidden, ident, mentions, poll, rest, withRole } from '../_support/steps.ts';
import { person } from './people.ts';
import { AGENT_RUN_TOOLS, agentRun, aiToolCalls, approvalsText, sendLimitOn } from '../workflows/helpers-logic.ts';

export const uses: BindingFile['uses'] = {
  'conversations.email.ac6': [...SENDER_TOOLS, ...AGENT_RUN_TOOLS, 'contacts.create', 'conversations.send'],
  'conversations.email.ac1': [...SENDER_TOOLS, ...TEXTED_TOOLS, 'conversations.attachments.upload', 'email.events.receive'],
  'conversations.email.ac2': [...MAILBOX_TOOLS, ...READ_TOOLS, 'contacts.create'],
  'conversations.email.ac3': [...SENDER_TOOLS, 'contacts.create'],
  'conversations.email.ac4': [...SENDER_TOOLS, 'contacts.create'],
  'conversations.email.ac7': [...SENDER_TOOLS, 'contacts.create'],
  'conversations.email.ac5': [...SENDER_TOOLS, ...TEXTED_TOOLS, 'email.events.receive', 'conversations.messages.get'],
};

type PageWindow = { addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void; __emailMessages?: unknown[] };

export default {
  'conversations.email.ac1': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const kim = rest(h, KIM);
    const subject = fresh('Your invoice');
    const { conversation } = await texted(h, expect, ada, fresh('can you email me the invoice'));
    const pdf = await done(expect, kim, V.Upload, { conversationId: conversation.id, fileName: 'invoice.pdf', contentType: 'application/pdf', contentBase64: PDF, channel: 'email' }, 'attaching a PDF');
    const mark = fake(h, 'email').sent.length;
    const message = await done(
      expect,
      kim,
      V.Send,
      { conversationId: conversation.id, channel: 'email', from: CAST_SENDER, subject, body: 'Your invoice is attached.', attachmentIds: [pdf.id] },
      'Kim emails Ada with the PDF',
    );
    const got = await poll(async () => {
      const mails = fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(ada.email ?? ''));
      return mails.length ? mails : null;
    }, 'the email at the fake provider');
    expect.equal(got.length, 1, 'the fake email provider receives one email');
    const mail = got[0];
    if (!mail) throw new Error('no email captured');
    expect.equal(mail.from.toLowerCase().includes(CAST_SENDER), true, 'from hello@acme.example');
    expect.equal(mail.attachments?.map((a) => a.fileName), ['invoice.pdf'], 'with the PDF');
    const replyTo = mail.replyTo ?? message.replyTo ?? '';
    expect.ok(replyTo.endsWith(`@${from.replyDomain}`), `its Reply-To is on ${from.replyDomain}: ${replyTo}`);
    const reply = `Re: ${subject}`;
    const result = await fake(h, 'email').receive({ from: ada.email ?? '', to: [replyTo], subject: reply, text: 'Thanks, paid.' });
    expect.ok(result.status >= 200 && result.status < 300, `the receiver accepts Ada's reply (status ${result.status})`);
    const back = await waitFor(h, expect, ada.id, (m) => m.direction === 'inbound' && m.subject === reply, "Ada's reply in the conversation", 10_000, KIM);
    expect.equal(back.message.conversationId, message.conversationId, 'the reply threads into the same conversation');
  },
  'conversations.email.ac2': async ({ h, expect }) => {
    const box = await mailbox(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const subject = fresh('Contract question');
    const { conversation } = await mailToSam(h, expect, ada.id, ada.email ?? '', subject);
    const body = fresh('Happy to help');
    const reply = await done(expect, rest(h, USER), V.Send, { conversationId: conversation.id, channel: 'email', subject: `Re: ${subject}`, body }, 'Sam replies from the conversation');
    expect.equal(reply.mailboxId, box.id, "the reply goes through Sam's mailbox");
    const sentMail = await poll(async () => fake(h, 'gmail').sent(SAM_MAILBOX).find((m) => m.text.includes(body)) ?? null, "the reply in Sam's Gmail sent mail", 60_000);
    expect.equal(sentMail.to, [ada.email], 'sent to Ada');
    const hers = fake(h, 'gmail').inbox(SAM_MAILBOX).find((m) => m.subject === subject);
    expect.equal(sentMail.threadId, hers?.threadId, 'in the same thread as her email');
    expect.ok((await entriesOf(h, expect, conversation.id)).some((m) => m.id === reply.id && m.direction === 'outbound'), "the reply appears in Ada's conversation");
  },
  'conversations.email.ac3': async ({ h, expect }) => {
    await sender(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const mark = fake(h, 'email').sent.length;
    const outcome = await call(rest(h, USER), V.Send, { contactId: ada.id, channel: 'email', from: 'sales@acme.example', subject: 'Hello', body: 'Hello Ada' });
    expect.ok(!outcome.ok && ['invalid_input', 'not_found'].includes(outcome.error.code), `the send is refused: ${JSON.stringify(outcome)}`);
    if (!outcome.ok) mentions(expect, outcome.error.message, ['sales@acme.example'], 'the error names the unverified sender address');
    expect.equal(fake(h, 'email').sent.length, mark, 'nothing is sent');
  },
  'conversations.email.ac4': async ({ h, expect }) => {
    await sender(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const mark = fake(h, 'email').sent.length;
    await withRole(h, USER, without('conversations', ['send']), async () => {
      forbidden(expect, await call(rest(h, USER), V.Send, { contactId: ada.id, channel: 'email', from: CAST_SENDER, subject: 'Hello', body: 'Hello Ada' }), 'emailing without send in Conversations');
    });
    expect.equal(fake(h, 'email').sent.length, mark, 'nothing is sent');
  },
  'conversations.email.ac5': async ({ h, expect }) => {
    await sender(h, expect);
    const ada = await person(h, expect, 'Ada Lovelace', true);
    const kim = rest(h, KIM);
    const { conversation } = await texted(h, expect, ada, fresh('please email me the plan'));
    const subject = fresh('The plan');
    const mark = fake(h, 'email').sent.length;
    const message = await done(expect, kim, V.Send, { conversationId: conversation.id, channel: 'email', from: CAST_SENDER, subject, body: 'Here is the plan.' }, 'Kim emails Ada');
    const mail = await poll(async () => fake(h, 'email').sent.slice(mark).find((m) => m.to.includes(ada.email ?? '')) ?? null, 'the email at the fake provider');
    const replyTo = mail.replyTo ?? message.replyTo ?? '';
    const image = `https://images.example.test/pixel-${Date.now().toString(36)}.png`;
    const html = `<p>Thanks!</p><script>document.body.setAttribute('data-ran', 'yes'); parent.postMessage('email-script-ran', '*');</script><img src="${image}" alt="pixel" width="1" height="1">`;
    const reply = `Re: ${subject}`;
    const result = await fake(h, 'email').receive({ from: ada.email ?? '', to: [replyTo], subject: reply, text: 'Thanks!', html });
    expect.ok(result.status >= 200 && result.status < 300, `the receiver accepts Ada's reply (status ${result.status})`);
    const back = await waitFor(h, expect, ada.id, (m) => m.direction === 'inbound' && m.subject === reply, "Ada's reply in the conversation", 10_000, KIM);

    const browser = await h.browser();
    const page = await browser.page({ as: KIM, subAccount: 'Acme' });
    const asked: string[] = [];
    await page.route('https://images.example.test/**', (route) => {
      asked.push(route.request().url());
      return route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
    });
    await page.addInitScript({ content: "window.__emailMessages = []; window.addEventListener('message', (e) => window.__emailMessages.push(e.data));" });
    await page.goto(browser.path('Acme', `conversations/${back.message.conversationId}`));
    const frame = page.getByTestId('email-body').last();
    const shown = await frame.waitFor({ state: 'visible', timeout: 20_000 }).then(() => true, () => false);
    expect.ok(shown, `the email's body shows in a frame at ${page.url()}`);
    const sandbox = (await frame.getAttribute('sandbox')) ?? null;
    expect.ok(sandbox !== null, 'the frame is sandboxed');
    const allowed = (sandbox ?? '').split(/\s+/);
    expect.ok(!allowed.includes('allow-scripts') && !allowed.includes('allow-same-origin'), `with neither scripts nor the app's origin allowed: sandbox="${sandbox}"`);
    const body = page.frameLocator('[data-testid="email-body"]').last().locator('body');
    const text = await body.innerText({ timeout: 10_000 });
    expect.ok(text.includes('Thanks!'), `the frame shows the email: '${text}'`);
    await page.waitForTimeout(1_000);
    expect.equal(await body.getAttribute('data-ran'), null, 'the script did not run in the frame');
    const posted = await page.evaluate(() => (globalThis as unknown as PageWindow).__emailMessages ?? []);
    expect.ok(!posted.includes('email-script-ran'), `nothing from the script reached the app's page: ${JSON.stringify(posted)}`);
    expect.equal(asked, [], 'the remote image is not loaded on opening');
    await page.getByTestId('email-load-images').last().click({ timeout: 10_000 });
    const loaded = await poll(async () => (asked.length ? asked : null), 'the image asked for after choosing to load images', 10_000).catch((): string[] => []);
    expect.ok(loaded.includes(image), `the image loads once Kim chooses to load images: ${JSON.stringify(loaded)}`);
    expect.equal(await body.getAttribute('data-ran'), null, 'and the script still does not run');
  },
  'conversations.email.ac7': async ({ h, expect }) => {
    const acmes = (await sender(h, expect)).address;
    const nowhere = `hello@${ident(h, 'nowhere.example')}`;
    const zygmunt = await cast(h, expect, 'Zygmunt');
    const mark = fake(h, 'email').sent.length;
    const send = (from: string) => call(rest(h, BIRCH_ADMIN, 'Birch'), V.Send, { contactId: zygmunt.id, channel: 'email', from, subject: 'Hello', body: 'Hello' });
    const answer = (outcome: Outcome, from: string) => (outcome.ok ? null : { code: outcome.error.code, message: outcome.error.message.replaceAll(from, '<from>') });
    const outcome = await send(acmes);
    expect.ok(!outcome.ok, `the Admin of Birch emailing from ${acmes} is refused`);
    expect.equal(answer(outcome, acmes), answer(await send(nowhere), nowhere), `${acmes} answers in Birch exactly as an address no Sub-account has`);
    expect.equal(fake(h, 'email').sent.length, mark, 'nothing is sent');
  },
  'conversations.email.ac6': async ({ h, expect }) => {
    await sender(h, expect);
    const a = await ada(h, expect);
    const bob = ident(h, 'bob@example.com');
    await sendLimitOn(h, expect, async () => {
      const mark = fake(h, 'email').sent.length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['conversations.send'], [
        { tool: 'conversations.send', input: { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: 'Re: your quote', body: 'Here is your quote.', cc: [bob] } },
        { text: 'I replied to Ada.' },
      ]);
      const send = aiToolCalls(e, stepId).find((c) => c.tool === 'conversations.send');
      expect.ok(send?.approvalId, `the email waits for a person's approval, as the copied recipient is outside the Send limit: ${JSON.stringify(aiToolCalls(e, stepId))}`);
      expect.ok((await approvalsText(h, expect)).includes(send?.approvalId ?? 'none'), 'in the Approvals list');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect.equal(fake(h, 'email').sent.slice(mark).filter((m) => m.to.includes(a.email ?? '') || (m.cc ?? []).includes(bob)).length, 0, 'nothing is sent until someone approves');
    });
  },
} satisfies Bindings;
