// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_REPLY_DOMAIN, CAST_SENDER, E, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, recipient, sender, unsubscribeToken } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { V } from '../_support/messaging.ts';
import { P, as, developerApp, install, scopedKey } from '../_support/platform.ts';
import { ADMIN, OWNER, ada, call, cast, done, mentions, poll, refused, rest } from '../_support/steps.ts';
import { fundHarbor } from '../_support/wallet-sends.ts';
import { code, standIn } from '../_support/wallet.ts';

const RECEIPT = 'informational:receipts';

const KEY_TOOLS = ['keys.create'];

async function app(h: Harness, expect: Expect, subAccount = 'Acme') {
  return (await scopedKey(h, expect, { conversations: ['send'], contacts: ['view'] }, { subAccount })).driver;
}

async function adaAt(h: Harness, expect: Expect, mark: string) {
  const email = `ada.${mark}.${Date.now()}@example.com`;
  return { a: await ada(h, expect, { email }), email };
}

async function walletHolds(h: Harness, micros: bigint): Promise<void> {
  const s = await standIn(h);
  try {
    for (const sub of h.world.subAccounts.filter((x) => x.accountId === s.accountId)) await s.set(code.slice(s.accountId, sub.id), 0n);
    await s.set(code.wallet(s.accountId), micros);
  } finally {
    await s.close();
  }
}

const header = (headers: Record<string, string>, name: string): string | undefined => Object.entries(headers).find(([k]) => k.toLowerCase() === name)?.[1];

export const uses: BindingFile['uses'] = {
  'email.send.ac1': [...SENDER_TOOLS, ...MARKETING_TOOLS, ...KEY_TOOLS, 'contacts.create'],
  'email.send.ac2': [...SENDER_TOOLS, 'developer-apps.create', 'apps.install', 'contacts.create'],
  'email.send.ac3': [...SENDER_TOOLS, ...KEY_TOOLS, 'contacts.create'],
  'email.send.ac4': [...SENDER_TOOLS, ...MARKETING_TOOLS, ...KEY_TOOLS, 'contacts.create', 'conversations.send', 'email.unsubscribe'],
  'email.send.ac5': [...SENDER_TOOLS, ...KEY_TOOLS, 'contacts.create'],
  'email.send.ac6': [...SENDER_TOOLS, ...KEY_TOOLS, 'contacts.create'],
  'email.send.ac8': [...SENDER_TOOLS, ...KEY_TOOLS],
  'email.send.ac7': [...SENDER_TOOLS, ...KEY_TOOLS, 'contacts.create', 'needs-attention.list'],
};

export default {
  'email.send.ac1': async ({ h, expect }) => {
    await sender(h, expect);
    await marketingReady(h, expect);
    const { a, email } = await adaAt(h, expect, 'ac1');
    const d = await app(h, expect);
    const mark = fake(h, 'email').sent.length;
    const out = await done(expect, d, E.EmailSend, { to: email, contactId: a.id, from: CAST_SENDER, subject: 'Our spring news', text: 'Hello from Acme', purpose: 'marketing' }, 'the App sending Ada a marketing email');
    expect.ok(out.status !== 'blocked' && out.status !== 'failed', `the email goes (${out.status}: ${out.statusDetail ?? ''})`);
    const got = await poll(async () => (mailTo(h, mark, email).length ? mailTo(h, mark, email) : null), 'the email at the provider');
    expect.equal(got.length, 1, 'the fake provider receives one email');
    const mail = got[0]!;
    unsubscribeToken(expect, mail);
    expect.ok(`${mail.text ?? ''} ${mail.html ?? ''}`.includes('1 Harbor Street'), "its footer carries Acme's postal address");
    const replyTo = mail.replyTo ?? header(mail.headers, 'reply-to') ?? '';
    expect.ok(replyTo.toLowerCase().endsWith(`@${CAST_REPLY_DOMAIN}`), `its Reply-To is a tracked address on ${CAST_REPLY_DOMAIN} (${replyTo})`);
    expect.ok(replyTo.split('@')[0] !== 'hello', 'the Reply-To is tracked, not the sender address itself');
  },

  'email.send.ac2': async ({ h, expect }) => {
    await sender(h, expect);
    const { a, email } = await adaAt(h, expect, 'ac2');
    const dev = await developerApp(h, expect, 'Contact reader', ['contacts.view']);
    const { driver } = await install(h, expect, h.as(ADMIN, { subAccount: 'Acme' }).driver('rest'), dev.developerApp.id);
    const mark = fake(h, 'email').sent.length;
    const outcome = await call(driver, E.EmailSend, { to: email, contactId: a.id, from: CAST_SENDER, subject: 'Your order', text: 'It is on its way.', purpose: RECEIPT });
    expect.refused(outcome, 'forbidden', 'the App without the send scope sending Ada an email');
    if (!outcome.ok) expect.ok(/conversations|send/i.test(outcome.error.message), `the refusal names the missing scope: ${outcome.error.message}`);
    expect.equal(mailTo(h, mark, email).length, 0, 'nothing is sent');
  },

  'email.send.ac3': async ({ h, expect }) => {
    await sender(h, expect);
    const { a, email } = await adaAt(h, expect, 'ac3');
    const d = await app(h, expect);
    const mark = fake(h, 'email').sent.length;
    const outcome = await call(d, E.EmailSend, { to: email, contactId: a.id, from: 'sales@other.example', subject: 'Your order', text: 'It is on its way.', purpose: RECEIPT });
    expect.refused(outcome, 'invalid_input', 'the App sending from sales@other.example');
    if (!outcome.ok) expect.ok(outcome.error.message.includes('sales@other.example'), `the error names the sender address: ${outcome.error.message}`);
    expect.equal(mailTo(h, mark, email).length, 0, 'nothing is sent');
  },

  'email.send.ac4': async ({ h, expect }) => {
    await sender(h, expect);
    await marketingReady(h, expect);
    const { a, email } = await adaAt(h, expect, 'ac4');
    const first = await done(expect, rest(h, ADMIN), V.Send, { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: `News ${Date.now()}`, body: 'Our news', purpose: 'marketing' }, 'the Admin emailing Ada our news');
    expect.ok(first.status !== 'blocked', 'the first marketing email goes');
    const mail = await poll(async () => fake(h, 'email').sent.filter((m) => m.to.includes(email)).at(-1) ?? null, 'the first email at the provider');
    await done(expect, recipient(h), E.Unsubscribe, { token: unsubscribeToken(expect, mail) }, 'Ada unsubscribes');
    const d = await app(h, expect);
    const mark = fake(h, 'email').sent.length;
    const marketing = await done(expect, d, E.EmailSend, { to: email, contactId: a.id, from: CAST_SENDER, subject: 'More news', text: 'Hello', purpose: 'marketing' }, 'the App sending Ada a marketing email');
    expect.equal(marketing.status, 'blocked', 'the marketing email is blocked before the provider');
    expect.equal(marketing.blockReason, 'unsubscribed', 'with the unsubscribe reason');
    const receipt = await done(expect, d, E.EmailSend, { to: email, contactId: a.id, from: CAST_SENDER, subject: 'Your receipt', text: 'Thanks for your order.', purpose: RECEIPT }, 'the App sending Ada an order receipt');
    expect.ok(receipt.status !== 'blocked' && receipt.status !== 'failed', `the receipt goes (${receipt.status}: ${receipt.statusDetail ?? ''})`);
    const got = await poll(async () => (mailTo(h, mark, email).length ? mailTo(h, mark, email) : null), 'the receipt at the provider');
    expect.equal(got.map((m) => m.subject), ['Your receipt'], 'only the receipt reaches the provider');
  },

  'email.send.ac5': async ({ h, expect }) => {
    const from = 'hello@birch.example';
    await sender(h, expect, from, 'Birch');
    const email = `zygmunt.ac5.${Date.now()}@example.com`;
    const z = await cast(h, expect, 'Zygmunt', { email });
    const d = await app(h, expect, 'Birch');
    const mark = fake(h, 'email').sent.length;
    const out = await done(expect, d, E.EmailSend, { to: email, contactId: z.id, from, subject: 'Birch news', text: 'Hello', purpose: 'marketing' }, 'the App sending a marketing email with no postal address on file');
    expect.ok(out.status !== 'blocked' && out.status !== 'failed', `it is sent (${out.status}: ${out.statusDetail ?? ''})`);
    const mail = await poll(async () => mailTo(h, mark, email)[0] ?? null, 'the email at the provider');
    unsubscribeToken(expect, mail);
    const body = `${mail.text ?? ''} ${mail.html ?? ''}`;
    expect.ok(/preferences/i.test(body), 'the footer has the preferences link');
    expect.ok(!body.includes('1 Harbor Street'), 'and no postal address');
  },

  'email.send.ac6': async ({ h, expect }) => {
    await sender(h, expect);
    const { a, email } = await adaAt(h, expect, 'ac6');
    const d = await app(h, expect);
    const input = { to: email, contactId: a.id, from: CAST_SENDER, subject: 'Your order', text: 'It is on its way.', purpose: RECEIPT };
    const operationId = crypto.randomUUID();
    const mark = fake(h, 'email').sent.length;
    fake(h, 'email').behaveNext('timeout-after-accept');
    const first = await call(d, E.EmailSend, input, { operationId });
    const retry = await call(d, E.EmailSend, input, { operationId });
    expect.ok(retry.ok, `the retry with the same operation_id answers: ${JSON.stringify(retry)}`);
    if (first.ok && retry.ok) expect.equal((retry.data as { id: string }).id, (first.data as { id: string }).id, 'the retry returns the saved result');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect.equal(mailTo(h, mark, email).length, 1, 'the provider received one email');
  },

  'email.send.ac7': async ({ h, expect }) => {
    await sender(h, expect);
    const d = await app(h, expect);
    const { a, email } = await adaAt(h, expect, 'ac7');
    await walletHolds(h, 0n);
    try {
      const mark = fake(h, 'email').sent.length;
      await call(d, E.EmailSend, { to: email, contactId: a.id, from: CAST_SENDER, subject: 'Your receipt', text: 'Thanks', purpose: RECEIPT });
      await h.engine?.settle();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect.equal(mailTo(h, mark, email).length, 0, 'nothing is sent');
      await poll(async () => {
        const items = await done(expect, as(h, OWNER, null), P.NeedsAttentionList, { wholeAccount: true }, "reading Harbor's Needs attention");
        return JSON.stringify(items).toLowerCase().includes('wallet') ? items : null;
      }, 'Needs attention saying the Wallet is empty', 10_000);
    } finally {
      await fundHarbor(h);
    }
  },
  'email.send.ac8': async ({ h, expect }) => {
    await sender(h, expect);
    const d = await app(h, expect, 'Birch');
    const to = `zygmunt.ac8.${Date.now()}@example.com`;
    const mark = fake(h, 'email').sent.length;
    const nowhere = `nobody.${Date.now()}@nowhere.example`;
    const acmes = await call(d, E.EmailSend, { to, from: CAST_SENDER, subject: 'Hello', text: 'Hello', purpose: RECEIPT });
    const none = await call(d, E.EmailSend, { to, from: nowhere, subject: 'Hello', text: 'Hello', purpose: RECEIPT });
    const text = refused(expect, acmes, 'invalid_input', "Birch's App sending from Acme's hello@acme.example", 'from');
    mentions(expect, text, [CAST_SENDER], "the error names hello@acme.example as not one of Birch's senders");
    refused(expect, none, 'invalid_input', 'the same App sending from an address no Sub-account has', 'from');
    expect.equal(none.ok ? null : none.error.message.replace(nowhere, '<address>'), acmes.ok ? null : acmes.error.message.replace(CAST_SENDER, '<address>'), 'answered exactly as for an address no Sub-account has');
    expect.equal(mailTo(h, mark, to).length, 0, 'nothing is sent');
  },
} satisfies Bindings;
