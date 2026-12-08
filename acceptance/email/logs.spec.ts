// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, E, SENT_TOOLS, emails, sent } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { V } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, C, ada, bob, call, clock, done, mentions, passTo, poll, refused, rest, withRole, ident } from '../_support/steps.ts';

const SEND = [...SENT_TOOLS, 'contacts.create'];

export const uses: BindingFile['uses'] = {
  'email.logs.ac1': [...SEND],
  'email.logs.ac2': [...SEND],
  'email.logs.ac3': [],
  'email.logs.ac4': [...SEND],
  'email.logs.ac5': [...SEND],
};

export default {
  'email.logs.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const record = await sent(h, expect, a.id, ident(h, 'ada@example.com'), ADMIN, { subject: 'Your invoice' });
    await fake(h, 'email').report(record.providerId, 'delivered');
    await passTo(h, clock(h) + 60_000);
    await fake(h, 'email').report(record.providerId, 'opened');
    const found = await poll(async () => {
      const row = (await emails(h, expect, ident(h, 'ada@example.com'), 'Sam')).find((e) => e.id === record.id);
      return row?.deliveredAt && row.openedAt ? row : null;
    }, 'the email delivered and opened in the log');
    expect.equal({ from: found.from, subject: found.subject }, { from: CAST_SENDER, subject: 'Your invoice' }, 'with the sender address and the subject');
  },
  'email.logs.ac2': async ({ h, expect }) => {
    const b = await bob(h, expect);
    await sent(h, expect, b.id, ident(h, 'bob@example.com'));
    await withRole(h, 'Kim', 'assigned', async () => {
      expect.equal(await emails(h, expect, ident(h, 'bob@example.com'), 'Kim'), [], "Kim, who does not own Bob, gets no results");
    });
  },
  'email.logs.ac3': async ({ h, expect }) => {
    const now = Date.now();
    const message = refused(
      expect,
      await call(rest(h, 'Sam'), E.LogList, { sentAfter: new Date(now).toISOString(), sentBefore: new Date(now - 86_400_000).toISOString() }),
      'invalid_input',
      'a date range that ends before it starts',
      'sentBefore',
    );
    mentions(expect, message, ['range'], 'the error names the date range');
  },
  'email.logs.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await sent(h, expect, a.id, ident(h, 'ada@example.com'));
    expect.equal(await emails(h, expect, ident(h, 'ada@example.com'), BIRCH_ADMIN, 'Birch'), [], 'the Admin of Birch gets no results');
  },
  'email.logs.ac5': async ({ h, expect }) => {
    const ids: string[] = [];
    for (const i of [1, 2, 3]) {
      const address = `bounce${i}.${Date.now()}@example.com`;
      const person = await ada(h, expect, { email: address });
      const record = await sent(h, expect, person.id, address);
      await fake(h, 'email').report(record.providerId, 'bounced', { bounce: 'permanent-other' });
      ids.push(record.id);
    }
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const theirs = await done(expect, birch, C.ContactCreate, { firstName: 'Zygmunt', email: `z.${Date.now()}@example.com` }, 'a Birch Contact');
    const birchMail = await done(expect, birch, V.Send, { contactId: theirs.id, channel: 'email', subject: 'Hi', body: 'Hi' }, 'Birch emails it');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const week = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const found = await poll(async () => {
      const page = await done(expect, assistant, E.LogList, { status: ['bounced'], sentAfter: week, limit: 200 }, "it searches this week's bounced emails");
      return ids.every((id) => page.emails.some((e) => e.id === id)) ? page.emails : null;
    }, 'the 3 bounced emails');
    expect.equal(found.length, 3, 'it gets the 3 emails');
    expect.ok(found.every((e) => e.bounce?.kind === 'permanent-other'), 'with their bounce kinds');
    expect.ok(!found.some((e) => e.messageId === birchMail.id), 'and nothing from Birch');
  },
} satisfies Bindings;
