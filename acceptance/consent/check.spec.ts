// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { SEND_TOOLS, channelAccount, send, smsTo, without } from '../_support/messaging.ts';
import { BIRCH_ADMIN, C, call, done, forbidden, mentions, refused, rest, withRole } from '../_support/steps.ts';
import { K, LEDGER, SAM, adaNew, daysAgo, ledger, withdraw } from './support.ts';

const EVERY = ['view', 'create', 'edit', 'delete', 'export', 'send'];

export const uses: BindingFile['uses'] = {
  'consent.check.ac1': LEDGER,
  'consent.check.ac2': LEDGER,
  'consent.check.ac3': [...LEDGER, ...SEND_TOOLS, 'conversations.send'],
  'consent.check.ac4': LEDGER,
  'consent.check.ac5': [...LEDGER, 'contacts.dnd.set'],
};

export default {
  'consent.check.ac1': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await withRole(h, SAM, without('contacts', EVERY), async () => {
      const outcome = await call(rest(h, SAM), K.ConsentCheck, { contactId: a.id, channel: 'sms', purpose: 'marketing' });
      forbidden(expect, outcome, 'checking without view in Contacts');
      expect.ok(!JSON.stringify(outcome).includes(a.phone), "nothing about Ada's consent is shown");
    });
  },

  'consent.check.ac2': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    refused(expect, await call(rest(h, BIRCH_ADMIN, 'Birch'), K.ConsentCheck, { contactId: a.id, channel: 'sms', purpose: 'marketing' }), 'not_found', "the Admin of Birch checks a send to Ada by id");
  },

  'consent.check.ac3': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    const main = await channelAccount(h, expect, 'Acme main number');
    await withdraw(h, expect, { contactId: a.id, channel: 'sms', method: 'keyword', words: 'STOP', at: daysAgo(1) }, 'Ada replied STOP yesterday');
    const mark = h.fakes.sms.sent.length;
    const input = { contactId: a.id, channel: 'sms', channelAccountId: main.id, body: 'Spring sale: 20% off this week', purpose: 'marketing' } as const;
    const agent = h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp');
    const byAgent = await send(h, expect, input, 'the Connected assistant sends Ada a marketing SMS', agent);
    const byUser = await send(h, expect, input, 'Sam sends the same SMS');
    expect.equal(byAgent.status, 'blocked', 'the send is blocked');
    expect.equal(smsTo(h, mark, a.phone).length, 0, 'before the provider');
    expect.equal(byAgent.statusDetail, byUser.statusDetail, 'with the same opt-out reason a User gets');
  },

  'consent.check.ac4': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    expect.equal((await ledger(h, expect, { contactId: a.id })).entries.length, 0, 'Ada has nothing on file');
    const decision = await done(expect, rest(h, SAM), K.ConsentCheck, { contactId: a.id, channel: 'sms', purpose: 'marketing' }, 'checking a marketing SMS to Ada');
    expect.equal(decision.allowed, true, `allowed: no consent on file is needed (${decision.message})`);
  },

  'consent.check.ac5': async ({ h, expect }) => {
    const a = await adaNew(h, expect);
    await done(expect, rest(h, SAM), C.DndSet, { id: a.id, channels: ['sms'], on: true }, "turning DND on for SMS on Ada's Contact");
    const decision = await done(expect, rest(h, SAM), K.ConsentCheck, { contactId: a.id, channel: 'sms', purpose: 'informational:appointments' }, 'checking an SMS to Ada');
    expect.equal(decision.allowed, false, 'blocked');
    expect.ok(/\bDND\b|do not disturb/i.test(`${decision.message} ${decision.fix ?? ''}`), `naming DND: ${decision.message}`);
    mentions(expect, decision.fix ?? '', ['off'], 'and that a User can turn it off');
  },
} satisfies Bindings;
