// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as C from '../contracts/contacts.ts';
import type { Out } from '../contracts/shared.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, P, USER, account, as, mailTo, uid } from '../_support/platform.ts';
import { R, ada, bob, call, done, field, forbidden, mentions, poll, refused, withRole } from '../_support/steps.ts';

async function drawer(h: Harness, expect: Expect, who = USER) {
  return done(expect, as(h, who), P.NotificationList, {}, `${who}'s drawer`);
}

async function arrives(h: Harness, expect: Expect, match: (n: Awaited<ReturnType<typeof drawer>>['notifications'][number]) => boolean, who = USER) {
  return poll(async () => (await drawer(h, expect, who)).notifications.find(match) ?? null, `a Notification for ${who}`, 10_000);
}

const assign = (h: Harness, expect: Expect, recordId: string, who = USER) => done(expect, as(h, ADMIN), R.OwnerSet, { recordId, ownerId: uid(h, who) }, `making ${who} the owner`);

const choose = (h: Harness, expect: Expect, who: string, kind: string, email: boolean) =>
  done(expect, as(h, who), P.PreferencesNotify, { choices: [{ kind, inApp: true, email }] }, `${who} choosing ${kind} by email ${email ? 'on' : 'off'}`);

async function news(h: Harness, expect: Expect, kind: string, users: string[], title: string) {
  await done(expect, as(h, ADMIN), P.NotificationSend, { userIds: users.map((u) => uid(h, u)), kind, title, body: title }, `sending ${kind} news`);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 1_500));

export const uses: BindingFile['uses'] = {
  'platform.notification.inbox.ac1': ['contacts.create', 'records.owner.set'],
  'platform.notification.inbox.ac2': ['contacts.create', 'records.owner.set'],
  'platform.notification.inbox.ac3': ['contacts.create', 'contacts.update', 'records.followers.add', 'custom-fields.create', 'custom-fields.list'],
  'platform.notification.inbox.ac4': ['contacts.create', 'records.owner.set'],
  'platform.notification.inbox.ac5': ['contacts.create', 'records.owner.set'],
  'platform.notification.inbox.ac6': ['contacts.create', 'records.owner.set', 'users.preferences.set'],
  'platform.notification.preferences.ac1': ['notifications.send', 'notifications.list'],
  'platform.notification.preferences.ac3': ['notifications.send'],
  'platform.notification.preferences.ac5': ['notifications.send', 'notifications.list'],
  'platform.notification.preferences.ac6': ['notifications.preferences.get'],
};

export default {
  'platform.notification.inbox.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const mark = h.fakes.email.sent.length;
    await assign(h, expect, a.id);
    await arrives(h, expect, (n) => n.recordId === a.id);
    const mail = await poll(async () => mailTo(h, USER, mark)[0] ?? null, 'the email to Sam', 10_000);
    expect.ok(`${mail.subject} ${mail.html ?? ''} ${mail.text ?? ''}`.includes('Harbor Digital'), "the email is in Harbor's Brand");
  },

  'platform.notification.inbox.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    await assign(h, expect, a.id);
    const mine = await arrives(h, expect, (n) => n.recordId === a.id);
    expect.refused(await call(as(h, 'Kim'), P.NotificationRead, { ids: [mine.id] }), 'not_found', "Kim reading Sam's Notification by id");
  },

  'platform.notification.inbox.ac3': async ({ h, expect }) => {
    const budget = await field(h, expect, 'Budget');
    const a = await ada(h, expect);
    await done(expect, as(h, ADMIN), R.FollowersAdd, { recordId: a.id, userIds: [uid(h, USER)] }, 'Sam follows Ada');
    await withRole(h, USER, 'assigned', async () => {
      await done(expect, as(h, ADMIN), C.ContactUpdate, { id: a.id, city: 'Nice', fields: { [budget.key]: 7777 } }, "changing Ada's Budget and city");
      const n = await arrives(h, expect, (x) => x.recordId === a.id && /nice/i.test(`${x.title} ${x.body}`));
      expect.ok(!JSON.stringify(n).includes('7777'), "Sam's Notification has no Budget value");
    });
  },

  'platform.notification.inbox.ac4': async ({ h, expect }) => {
    const b = await bob(h, expect);
    h.fakes.email.failNext({ code: 'bounced', message: 'Mailbox does not exist' });
    await assign(h, expect, b.id);
    await arrives(h, expect, (n) => n.recordId === b.id);
  },

  'platform.notification.inbox.ac5': async ({ h, expect }) => {
    for (let i = 0; i < 5; i++) {
      const c = await done(expect, as(h, ADMIN), C.ContactCreate, { firstName: `Unread ${i}`, email: `unread-${i}-${Date.now()}@example.com` }, 'a Contact');
      await assign(h, expect, c.id);
    }
    await poll(async () => ((await drawer(h, expect)).unread >= 5 ? true : null), 'five unread', 10_000);
    const read = await done(expect, as(h, USER), P.NotificationRead, { all: true }, 'marking all as read');
    expect.equal(read.unread, 0, 'his unread count is 0');
    expect.equal((await drawer(h, expect)).unread, 0, 'and stays 0');
  },

  'platform.notification.inbox.ac6': async ({ h, expect }) => {
    await done(expect, as(h, USER), P.PreferencesSet, { language: 'es' }, "Sam choosing 'es'");
    try {
      const a = await ada(h, expect);
      const mark = h.fakes.email.sent.length;
      await assign(h, expect, a.id);
      const mail = await poll(async () => mailTo(h, USER, mark)[0] ?? null, 'the email to Sam', 10_000);
      expect.ok(/lang="es/.test(mail.html ?? ''), "the email is in 'es'");
    } finally {
      await done(expect, as(h, USER), P.PreferencesSet, { language: 'en' }, 'Sam back on English');
    }
  },

  'platform.notification.preferences.ac1': async ({ h, expect }) => {
    await choose(h, expect, USER, 'message.new', false);
    try {
      const mark = h.fakes.email.sent.length;
      const title = `New message ${Date.now()}`;
      await news(h, expect, 'message.new', [USER], title);
      await arrives(h, expect, (n) => n.title === title);
      await settle();
      expect.equal(mailTo(h, USER, mark).filter((m) => m.subject.includes(title) || (m.text ?? '').includes(title)).length, 0, 'it reaches him only in the app');
    } finally {
      await choose(h, expect, USER, 'message.new', true);
    }
  },

  'platform.notification.preferences.ac2': async ({ h, expect }) => {
    forbidden(expect, await call(as(h, ADMIN), P.PreferencesNotify, { userId: uid(h, USER), choices: [{ kind: 'message.new', email: false }] }), "the Admin changing Sam's choices");
  },

  'platform.notification.preferences.ac3': async ({ h, expect }) => {
    await choose(h, expect, USER, 'booking.new', false);
    await done(expect, as(h, ADMIN), P.DefaultsNotify, { choices: [{ kind: 'booking.new', inApp: true, email: true }] }, 'booking email on by default');
    try {
      const mark = h.fakes.email.sent.length;
      const title = `Booking ${Date.now()}`;
      await news(h, expect, 'booking.new', ['Kim', USER], title);
      await poll(async () => (mailTo(h, 'Kim', mark).some((m) => `${m.subject} ${m.text ?? ''}`.includes(title)) ? true : null), 'booking email for Kim', 10_000);
      await settle();
      expect.equal(mailTo(h, USER, mark).filter((m) => `${m.subject} ${m.text ?? ''}`.includes(title)).length, 0, 'Sam still gets none');
    } finally {
      await choose(h, expect, USER, 'booking.new', true);
    }
  },

  'platform.notification.preferences.ac4': async ({ h, expect }) => {
    const text = refused(expect, await call(as(h, USER), P.PreferencesNotify, { choices: [{ kind: 'weather', email: false }] }), 'invalid_input', 'a kind that does not exist', 'choices.0.kind');
    mentions(expect, text, ['message.new', 'record.assigned'], 'the error lists the kinds');
  },

  'platform.notification.preferences.ac5': async ({ h, expect }) => {
    await choose(h, expect, USER, 'workflow', false);
    try {
      const mark = h.fakes.email.sent.length;
      const title = `Workflow news ${Date.now()}`;
      await news(h, expect, 'workflow', [USER], title);
      await arrives(h, expect, (n) => n.title === title);
      await settle();
      expect.equal(mailTo(h, USER, mark).filter((m) => `${m.subject} ${m.text ?? ''}`.includes(title)).length, 0, 'he gets it in the app only');
    } finally {
      await choose(h, expect, USER, 'workflow', true);
    }
  },

  'platform.notification.preferences.ac6': async ({ h, expect }) => {
    const harbor = account(h, OWNER);
    const birch = as(h, BIRCH_ADMIN, 'Birch');
    const of = (defaults: Defaults, kind: string) => defaults.find((d) => d.kind === kind);
    const taskDue = async (what: string) => (await done(expect, birch, P.PreferencesNotifyGet, {}, what)).choices.find((c) => c.kind === 'task.due');
    await done(expect, harbor, P.DefaultsNotify, { choices: [{ kind: 'task.due', push: false }] }, 'the Account making push off by default for tasks due');
    try {
      const before = await taskDue("Birch's Admin's choices before");
      expect.ok(before !== undefined && !before.own && !before.push, `Birch's Admin never chose for tasks due and follows the Account's default, push off: ${JSON.stringify(before)}`);
      const saved = await done(expect, birch, P.DefaultsNotify, { choices: [{ kind: 'booking.new', email: false }] }, "Birch's Admin making booking email off by default, naming that kind alone");
      expect.equal(of(saved.defaults, 'booking.new')?.email, false, 'booking email is off by default in Birch');
      expect.equal(of(saved.defaults, 'task.due')?.push, false, `Birch's defaults keep the Account's push off for tasks due: ${JSON.stringify(of(saved.defaults, 'task.due'))}`);
      expect.equal((await taskDue("Birch's Admin's choices after the save"))?.push, false, 'a User here who never chose gets no push for a task due');
      await done(expect, harbor, P.DefaultsNotify, { choices: [{ kind: 'task.due', push: true }] }, 'the Account turning that push on again');
      expect.equal((await taskDue("Birch's Admin's choices once the Account turned it on"))?.push, true, "Birch follows the Account's default it never set: push on again for tasks due");
    } finally {
      await call(birch, P.DefaultsNotify, { choices: [{ kind: 'booking.new', email: true }] });
      await call(harbor, P.DefaultsNotify, { choices: [{ kind: 'task.due', push: true }] });
    }
  },
} satisfies Bindings;

type Defaults = Out<typeof P.DefaultsNotify>['defaults'];
