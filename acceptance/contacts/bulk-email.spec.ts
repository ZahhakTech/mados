// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, ownSender, recipient, unsubscribeToken, type CastSender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { ADMIN, R, call, contactRights, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { unsubscribed } from './sends.ts';
import { BULK_TOOLS, outcomes, recipients, settled, start, untilJob, type Recipients, type SendAction } from './bulk-send.ts';

const TOOLS = [...BULK_TOOLS, ...SENDER_TOOLS, ...MARKETING_TOOLS, 'email-senders.update'];

async function defaultSender(h: Harness, expect: Expect): Promise<CastSender> {
  const hello = await ownSender(h, expect);
  await marketingReady(h, expect);
  await done(expect, rest(h, ADMIN), E.SenderUpdate, { id: hello.id, default: 'sub-account' }, `${hello.address} is the default sender`);
  return hello;
}

const email = (subject: string, body = 'Our spring hours are 9 to 5.'): SendAction => ({ type: 'send', channel: 'email', subject, body });

function mailsTo(h: Harness, mark: number, set: Recipients) {
  return set.emails.flatMap((address) => (address === null ? [] : mailTo(h, mark, address)));
}

async function emailed(h: Harness, expect: Expect, set: Recipients, action: SendAction) {
  const sam = rest(h, 'Sam');
  const job = await start(h, expect, { kind: 'contact', selection: { filter: set.filter }, action }, 'emailing the selection');
  return untilJob(h, expect, sam, job.id, settled, 'the bulk email finishing');
}

export const uses: BindingFile['uses'] = {
  'contacts.bulk.email.ac1': TOOLS,
  'contacts.bulk.email.ac2': TOOLS,
  'contacts.bulk.email.ac3': [...TOOLS, 'consent.withdraw'],
  'contacts.bulk.email.ac4': TOOLS,
  'contacts.bulk.email.ac5': TOOLS,
  'contacts.bulk.email.ac6': [...TOOLS, 'email.unsubscribe'],
  'contacts.bulk.email.ac7': TOOLS,
};

export default {
  'contacts.bulk.email.ac1': async ({ h, expect }) => {
    const hello = await defaultSender(h, expect);
    const set = await recipients(h, expect, 50);
    const mark = fake(h, 'email').sent.length;
    await emailed(h, expect, set, email('Spring hours'));
    const mails = mailsTo(h, mark, set);
    expect.equal(mails.length, 50, 'the fake email provider receives 50 emails');
    for (const address of set.emails) if (address) expect.equal(mailTo(h, mark, address).length, 1, `one to ${address}`);
    expect.ok(mails.every((m) => m.to.length === 1), 'each to one Contact, none sharing an email');
    expect.ok(mails.every((m) => m.from.toLowerCase().includes(hello.address)), `from ${hello.address}`);
    for (const m of mails) unsubscribeToken(expect, m);
  },
  'contacts.bulk.email.ac2': async ({ h, expect }) => {
    await defaultSender(h, expect);
    const set = await recipients(h, expect, 2, { names: ['Ada', 'Bob'], cityNames: ['Paris'], noCity: 1 });
    const mark = fake(h, 'email').sent.length;
    await emailed(h, expect, set, email('News for {{contact.first_name}} in {{contact.city|your area}}'));
    const [ada, bob] = set.emails;
    expect.equal(mailTo(h, mark, ada ?? '').map((m) => m.subject), ['News for Ada in Paris'], "Ada's subject reads 'News for Ada in Paris'");
    expect.equal(mailTo(h, mark, bob ?? '').map((m) => m.subject), ['News for Bob in your area'], "Bob's reads 'News for Bob in your area'");
  },
  'contacts.bulk.email.ac3': async ({ h, expect }) => {
    await defaultSender(h, expect);
    const set = await recipients(h, expect, 50, { noEmail: 2 });
    const gone = set.emails[0] ?? '';
    await unsubscribed(h, expect, gone);
    const mark = fake(h, 'email').sent.length;
    const job = await emailed(h, expect, set, email('Spring hours'));
    expect.equal(mailsTo(h, mark, set).length, 47, '47 emails go');
    expect.equal(mailTo(h, mark, gone).length, 0, 'none to the Contact who unsubscribed');
    const skipped = outcomes(job, 'skipped');
    expect.equal(skipped.size, 3, 'the 3 are skipped');
    for (const id of set.ids.slice(-2)) mentions(expect, skipped.get(id) ?? '', ['email'], 'a Contact with no email address, with that reason');
    mentions(expect, skipped.get(set.ids[0] ?? '') ?? '', ['unsubscribe'], 'the Contact who unsubscribed, with that reason');
  },
  'contacts.bulk.email.ac4': async ({ h, expect }) => {
    await defaultSender(h, expect);
    const set = await recipients(h, expect, 50);
    const mark = fake(h, 'email').sent.length;
    await withRole(h, 'Kim', { rights: contactRights(['send'], 'conversations') }, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: email('Spring hours') }), `emailing the selection over ${d.surface}`);
      }
    });
    await h.engine?.settle();
    expect.equal(mailsTo(h, mark, set).length, 0, 'nothing is sent');
  },
  'contacts.bulk.email.ac5': async ({ h, expect }) => {
    await defaultSender(h, expect);
    const set = await recipients(h, expect, 50);
    const mark = fake(h, 'email').sent.length;
    refused(expect, await call(rest(h, 'Sam'), R.BulkStart, { kind: 'contact', selection: { filter: set.filter }, action: email('') }), 'invalid_input', 'emailing with an empty subject', 'action.subject');
    await h.engine?.settle();
    expect.equal(mailsTo(h, mark, set).length, 0, 'nothing is sent');
  },
  'contacts.bulk.email.ac6': async ({ h, expect }) => {
    await defaultSender(h, expect);
    const set = await recipients(h, expect, 5);
    const first = fake(h, 'email').sent.length;
    await emailed(h, expect, set, email('Spring hours'));
    const leaver = set.emails[0] ?? '';
    const [mail] = mailTo(h, first, leaver);
    if (!mail) throw new Error('the first bulk email did not reach the first recipient');
    await done(expect, recipient(h), E.Unsubscribe, { token: unsubscribeToken(expect, mail) }, 'the recipient uses the one-click unsubscribe');
    const second = fake(h, 'email').sent.length;
    const job = await emailed(h, expect, set, email('Summer hours'));
    expect.equal(mailTo(h, second, leaver).length, 0, 'that Contact gets no second email');
    mentions(expect, outcomes(job, 'skipped').get(set.ids[0] ?? '') ?? '', ['unsubscribe'], 'skipped as unsubscribed');
    expect.equal(mailsTo(h, second, set).length, 4, 'the other 4 get the second email');
  },
  'contacts.bulk.email.ac7': async ({ h, expect }) => {
    await defaultSender(h, expect);
    const set = await recipients(h, expect, 5);
    const mark = fake(h, 'email').sent.length;
    await emailed(h, expect, set, { ...email('Our summer hours', 'We open at 8 from June.'), purpose: 'informational:hours' });
    const mails = mailsTo(h, mark, set);
    expect.equal(mails.length, 5, 'each of the 5 gets the email');
    for (const m of mails) unsubscribeToken(expect, m);
  },
} satisfies Bindings;
