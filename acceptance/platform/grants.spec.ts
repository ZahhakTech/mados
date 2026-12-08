// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import { ADMIN, BIRCH_ADMIN, P, USER, as, connect } from '../_support/platform.ts';
import * as AIC from '../contracts/ai.ts';
import { funded } from '../_support/email.ts';
import { ACCOUNT_TOOLS, V, channelAccount } from '../_support/messaging.ts';
import { ada, call, done, forbidden, loggedBy, mentions, poll, refused } from '../_support/steps.ts';

const reads = (d: Parameters<typeof call>[0]) => call(d, C.ContactList, { limit: 1 });

export const uses: BindingFile['uses'] = {
  'platform.grant.manage.ac6': ['grants.create', 'grants.update', 'contacts.list', 'ai.text.draft', 'approvals.get'],
  'platform.grant.manage.ac1': ['grants.create', 'contacts.list'],
  'platform.grant.manage.ac2': ['grants.create', 'contacts.create', 'contacts.list', 'conversations.send', ...ACCOUNT_TOOLS],
  'platform.grant.manage.ac3': ['grants.create'],
  'platform.grant.manage.ac4': ['grants.create', 'contacts.list', 'notifications.list'],
  'platform.grant.manage.ac5': ['grants.create', 'contacts.list'],
  'platform.grant.manage.ac7': ['grants.create'],
};


export default {
  'platform.grant.manage.ac1': async ({ h, expect }) => {
    const { grant, driver } = await connect(h, expect, USER);
    expect.done(await reads(driver), 'the assistant works before');
    await done(expect, as(h, USER), P.GrantRevoke, { id: grant.id }, 'Sam revoking it');
    expect.ok(!(await reads(driver)).ok, 'its next call is refused');
    await loggedBy(h, expect, grant.id, USER, 'revoking it');
  },

  'platform.grant.manage.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const number = await channelAccount(h, expect, 'Acme main number');
    const { grant, driver } = await connect(h, expect, USER, { access: 'full' });
    await done(expect, as(h, USER), P.GrantUpdate, { id: grant.id, withoutTools: [V.Send.name] }, 'Sam removing send from its Grant');
    const sent = await call(driver, V.Send, { contactId: a.id, channel: 'sms', channelAccountId: number.id, body: 'Hello from the assistant' });
    mentions(expect, refused(expect, sent, 'forbidden', 'its next send'), ['Grant'], 'refused naming the Grant');
    expect.done(await reads(driver), 'its reads still work');
  },

  'platform.grant.manage.ac3': async ({ h, expect }) => {
    const { grant } = await connect(h, expect, USER);
    forbidden(expect, await call(as(h, 'Kim'), P.GrantRevoke, { id: grant.id }), "Kim revoking Sam's Grant");
  },

  'platform.grant.manage.ac4': async ({ h, expect }) => {
    const { grant, driver } = await connect(h, expect, USER);
    const before = (await done(expect, as(h, USER), P.NotificationList, {}, "Sam's Notifications")).notifications.length;
    await done(expect, as(h, ADMIN), P.GrantRevoke, { id: grant.id }, 'the Admin revoking it');
    expect.ok(!(await reads(driver)).ok, "the assistant's next call is refused");
    await poll(async () => {
      const now = (await done(expect, as(h, USER), P.NotificationList, {}, "Sam's Notifications")).notifications.length;
      return now > before ? true : null;
    }, 'a Notification for Sam', 10_000);
  },

  'platform.grant.manage.ac5': async ({ h, expect }) => {
    const { driver } = await connect(h, expect, USER, { expiresAt: new Date(Date.now() + 2_000).toISOString() });
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    const outcome = await reads(driver);
    expect.ok(!outcome.ok, 'refused');
    mentions(expect, outcome.ok ? '' : outcome.error.message, ['expired', 'reconnect'], 'saying the Grant expired and Sam must reconnect');
  },

  'platform.grant.manage.ac7': async ({ h, expect }) => {
    const { grant } = await connect(h, expect, USER);
    const listed = await done(expect, as(h, BIRCH_ADMIN, 'Birch'), P.GrantList, {}, "Birch's Admin listing Grants");
    expect.ok(!listed.grants.some((g) => g.id === grant.id), "Sam's Grant is not listed");
  },
  'platform.grant.manage.ac6': async ({ h, expect }) => {
    await funded(h, expect);
    const { grant, driver } = await connect(h, expect, USER, { access: 'full', spendingCap: { amountMicros: 1, currency: 'USD' } });
    const first = await call(driver, AIC.TextDraft, { action: 'draft', brief: 'A short thank-you note to a customer.' });
    const used = await done(expect, as(h, USER), P.GrantList, { userId: h.world.user(USER).id }, "Sam's Grants");
    const now = used.grants.find((g) => g.id === grant.id);
    expect.ok(!first.ok || (now?.spent.amountMicros ?? 0) >= 1, `its spending cap is used up: ${JSON.stringify({ first: first.ok, spent: now?.spent })}`);
    const asked = await call(driver, AIC.TextDraft, { action: 'draft', brief: 'A short welcome note to a customer.' });
    expect.refused(asked, 'approval_required', 'the AI draft waits for a person\'s approval');
    expect.done(await reads(driver), 'free reads still work meanwhile');
  },
} satisfies Bindings;
