// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { A, client, owner, revive, subId } from '../_support/account.ts';
import { ACME_USER, OWNER, withoutRight } from '../_support/money.ts';
import { person } from '../conversations/people.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, V, channelAccount, conversationsOf, entriesOf, fresh, numberOf, sms, textIn, waitMessage } from '../_support/messaging.ts';
import { C, call, clock, done, forbidden, loggedBy, mentions, passTo, poll, rest } from '../_support/steps.ts';
import * as K from '../contracts/consent.ts';

async function paused(h: Harness, expect: Expect): Promise<boolean> {
  return ((await client(h, expect, subId(h, 'Acme')))?.pausedAt ?? null) !== null;
}

async function pauseAcme(h: Harness, expect: Expect): Promise<void> {
  if (!(await paused(h, expect))) await done(expect, owner(h), A.ClientsPause, { id: subId(h, 'Acme') }, 'pausing Acme');
}

export const uses: BindingFile['uses'] = {
  'account.client.pause.ac1': ['contacts.list', 'clients.list', 'clients.resume'],
  'account.client.pause.ac4': ['clients.list'],
  'account.client.pause.ac5': ['clients.list', 'clients.resume'],
  'account.client.pause.ac6': ['contacts.list', 'clients.list'],
  'account.client.pause.ac7': ['contacts.list', 'clients.list', 'clients.resume'],

  'account.client.pause.ac2': ['contacts.create', 'conversations.send', 'consent.check', 'clients.list', 'clients.resume', ...ACCOUNT_TOOLS, ...READ_TOOLS],
  'account.client.pause.ac3': ['contacts.create', 'conversations.send', 'conversations.messages.get', 'clients.list', 'clients.resume', ...ACCOUNT_TOOLS],
};

export default {
  'account.client.pause.ac2': async ({ h, expect }) => {
    const a = await person(h, expect);
    await sms(h, expect, a.id, fresh('Your order is ready'));
    await pauseAcme(h, expect);
    try {
      await textIn(h, expect, { from: a.phone ?? '', to: numberOf('Acme main number'), body: 'STOP' }, 'Ada replies STOP');
      await poll(async () => {
        for (const c of await conversationsOf(h, expect, a.id, OWNER)) if ((await entriesOf(h, expect, c.id, OWNER)).some((m) => m.direction === 'inbound' && m.body === 'STOP')) return true;
        return null;
      }, 'the reply to be received', 10_000);
      const decision = await done(expect, rest(h, OWNER, 'Acme'), K.ConsentCheck, { contactId: a.id, channel: 'sms', purpose: 'marketing' }, 'checking whether Ada may be texted');
      expect.equal(decision.allowed, false, `her opt-out is recorded: ${JSON.stringify(decision)}`);
    } finally {
      await revive(h, expect, subId(h, 'Acme'));
    }
  },
  'account.client.pause.ac3': async ({ h, expect }) => {
    const a = await person(h, expect);
    const number = await channelAccount(h, expect, 'Acme main number');
    const at = clock(h) + 2 * 3_600_000;
    const body = fresh('Reminder for tomorrow');
    const scheduled = await done(expect, rest(h, 'Sam'), V.Send, { contactId: a.id, channel: 'sms', channelAccountId: number.id, body, scheduledAt: new Date(at).toISOString() }, 'Sam schedules an SMS to Ada');
    const mark = h.fakes.sms.sent.length;
    await pauseAcme(h, expect);
    try {
      await passTo(h, at + 60_000);
    } finally {
      await revive(h, expect, subId(h, 'Acme'));
    }
    await passTo(h, clock(h) + 60_000);
    expect.ok(!h.fakes.sms.sent.slice(mark).some((m) => m.body === body || m.body.startsWith(`${body}\n`)), 'the SMS was never sent (with or without a first-text footer)');
    const message = await waitMessage(h, expect, scheduled.id, (m) => m.status !== 'scheduled' && m.status !== 'queued', 'the message to settle', 'Sam');
    mentions(expect, `${message.status} ${message.statusDetail ?? ''}`, ['paused'], 'the message shows it was skipped because Acme was paused');
  },
  'account.client.pause.ac1': async ({ h, expect }) => {
    await done(expect, rest(h, ACME_USER, 'Acme'), C.ContactList, { limit: 1 }, "Acme's User role is signed in");
    try {
      await done(expect, owner(h), A.ClientsPause, { id: subId(h, 'Acme') }, 'pausing Acme');
      expect.ok(await paused(h, expect), 'Acme shows as paused in the client list');
      const outcome = await call(rest(h, ACME_USER, 'Acme'), C.ContactList, { limit: 1 });
      expect.ok(!outcome.ok && ['unauthenticated', 'forbidden'].includes(outcome.error.code), `Acme's User role is signed out: ${JSON.stringify(outcome)}`);
      if (!outcome.ok) mentions(expect, outcome.error.message, ['paused'], 'with a message that Acme is paused');
      await loggedBy(h, expect, subId(h, 'Acme'), OWNER, 'the pause');
    } finally {
      await revive(h, expect, subId(h, 'Acme'));
    }
  },
  'account.client.pause.ac4': async ({ h, expect }) => {
    await withoutRight(h, 'clients', 'edit', async () => {
      for (const d of h.as('Sam', { subAccount: null }).drivers) forbidden(expect, await call(d, A.ClientsPause, { id: subId(h, 'Acme') }), `over ${d.surface}`);
    });
    expect.ok(!(await paused(h, expect)), 'Acme stays active');
  },
  'account.client.pause.ac5': async ({ h, expect }) => {
    await pauseAcme(h, expect);
    try {
      await done(expect, owner(h), A.ClientsPause, { id: subId(h, 'Acme') }, 'pausing Acme again');
      expect.ok(await paused(h, expect), 'Acme stays paused');
    } finally {
      await revive(h, expect, subId(h, 'Acme'));
    }
  },
  'account.client.pause.ac6': async ({ h, expect }) => {
    await pauseAcme(h, expect);
    await done(expect, owner(h), A.ClientsResume, { id: subId(h, 'Acme') }, 'resuming Acme');
    expect.ok(!(await paused(h, expect)), 'Acme is active');
    await done(expect, rest(h, ACME_USER, 'Acme'), C.ContactList, { limit: 1 }, "Acme's staff can sign in again");
    await loggedBy(h, expect, subId(h, 'Acme'), OWNER, 'the resume');
  },
  'account.client.pause.ac7': async ({ h, expect }) => {
    await pauseAcme(h, expect);
    try {
      await done(expect, rest(h, OWNER, 'Acme'), C.ContactList, { limit: 5 }, "the Owner opens Acme's Contacts");
      expect.ok(await paused(h, expect), 'and Acme shows as paused');
    } finally {
      await revive(h, expect, subId(h, 'Acme'));
    }
  },
} satisfies Bindings;
