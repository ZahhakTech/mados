// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { person } from '../conversations/people.ts';
import { withdraw } from '../consent/support.ts';
import { CAST_SENDER, MARKETING_TOOLS, SENDER_TOOLS, marketingReady, sender } from '../_support/email.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, V, fresh, sms, texted } from '../_support/messaging.ts';
import { C, OWNER, VIEW_ONLY, call, cast, done, forbidden, mentions, rest, undoLast, withRole, type Contact } from '../_support/steps.ts';
import { EMAIL_TOOLS, emailFrom, enrol, key, live, manual, settle, skipped, wait } from '../workflows/helpers-build.ts';

const SMS = ['contacts.create', ...ACCOUNT_TOOLS, ...READ_TOOLS];
const EMAIL = [...SENDER_TOOLS, ...MARKETING_TOOLS];

async function dndOf(h: Harness, expect: Expect, id: string): Promise<string[]> {
  return expect.done<{ dnd: string[] }>(await rest(h, OWNER).call(C.ContactGet.name, { id }), 'reading the Contact').dnd;
}

interface HistoryEntry {
  kind: string;
  dnd?: 'on' | 'off';
  channel: string | null;
  purpose?: string | null;
  source: string;
  note: string | null;
}

async function historyOf(h: Harness, expect: Expect, id: string): Promise<HistoryEntry[]> {
  return expect.done<{ entries: HistoryEntry[] }>(await rest(h, OWNER).call('consent.list', { contactId: id, limit: 200 }), "reading the Contact's consent history").entries;
}

const dndChanges = (entries: readonly HistoryEntry[], channel: string) => entries.filter((e) => e.kind === 'dnd' && (e.channel === channel || e.channel === null)).map((e) => e.dnd ?? '(none)');

async function email(h: Harness, expect: Expect, a: Contact, purpose?: string) {
  await sender(h, expect);
  return done(
    expect,
    rest(h, 'Sam'),
    V.Send,
    { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: fresh('Hello'), body: 'Hello from Acme', ...(purpose ? { purpose } : {}) },
    `emailing ${a.email ?? ''}`,
  );
}

export const uses: BindingFile['uses'] = {
  'contacts.dnd.set.ac1': [...SMS, ...EMAIL, 'contacts.get'],
  'contacts.dnd.set.ac2': [...EMAIL_TOOLS, 'contacts.create', 'workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get'],
  'contacts.dnd.set.ac3': ['contacts.create', 'contacts.get'],
  'contacts.dnd.set.ac4': [...SMS, 'contacts.get', 'consent.list'],
  'contacts.dnd.set.ac5': [...EMAIL, 'contacts.create', 'consent.withdraw', 'consent.list'],
  'contacts.dnd.set.ac6': [...SMS],
  'contacts.dnd.set.ac7': ['contacts.create', 'contacts.get', 'activity-log.undo', 'consent.list'],
};

export default {
  'contacts.dnd.set.ac1': async ({ h, expect }) => {
    const a = await person(h, expect, 'Ada Lovelace', true);
    await done(expect, rest(h, 'Sam'), C.DndSet, { id: a.id, channels: ['sms'], on: true }, 'turning DND on for SMS');
    const mark = h.fakes.sms.sent.length;
    const text = await sms(h, expect, a.id, fresh('Your order is ready'));
    expect.equal(text.status, 'blocked', 'a manual SMS to Ada is blocked');
    mentions(expect, text.statusDetail ?? '', ['DND'], 'with the DND reason');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the SMS provider');
    const mail = await email(h, expect, a);
    expect.ok(mail.status !== 'blocked', `an email to her still goes, got ${mail.status}: ${mail.statusDetail ?? ''}`);
    await texted(h, expect, a, fresh('Is my order ready?'));
  },
  'contacts.dnd.set.ac2': async ({ h, expect }) => {
    const a = await person(h, expect, 'Ada Lovelace', true);
    const mailId = key('email');
    const wf = await live(h, expect, 'Nurture', manual([wait(8, 'seconds'), await emailFrom(h, expect, 'Tips for week two', 'Here are some tips.', mailId)]));
    const started = await enrol(h, expect, wf.id, a.id);
    await done(expect, rest(h, 'Sam'), C.DndSet, { id: a.id, channels: 'all', on: true }, 'turning DND on for all Channels');
    const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'her Enrollment to pass the email step');
    skipped(expect, e, mailId, ['DND'], 'the next email step skips Ada with the DND reason');
  },
  'contacts.dnd.set.ac3': async ({ h, expect }) => {
    const a = await cast(h, expect, 'Ada Lovelace');
    await withRole(h, 'Kim', VIEW_ONLY, async () => {
      for (const d of h.as('Kim', { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, C.DndSet, { id: a.id, channels: 'all', on: true }), `turning DND on over ${d.surface}`);
    });
    expect.equal(await dndOf(h, expect, a.id), [], 'nothing changes');
  },
  'contacts.dnd.set.ac4': async ({ h, expect }) => {
    const a = await person(h, expect);
    await texted(h, expect, a, 'STOP');
    const off = await done(expect, rest(h, 'Sam'), C.DndSet, { id: a.id, channels: ['sms'], on: false }, 'turning SMS DND off');
    const text = await sms(h, expect, a.id, fresh('Our spring offer'));
    expect.equal(text.status, 'blocked', 'SMS stays blocked');
    const said = `${JSON.stringify(off.optOuts)} ${text.statusDetail ?? ''}`;
    mentions(expect, said, ['START'], 'Ada must text START to get SMS again');
    expect.ok(off.optOuts.some((o) => o.channel === 'sms'), `the answer lists her SMS opt-out, got ${JSON.stringify(off.optOuts)}`);
    const history = await historyOf(h, expect, a.id);
    expect.equal(dndChanges(history, 'sms'), ['off'], `her consent history shows turning SMS DND off as a dnd entry, off, got ${JSON.stringify(history)}`);
    expect.ok(history.some((e) => e.kind === 'withdrawal' && e.channel === 'sms'), 'her STOP stays a withdrawal');
    expect.ok(!history.some((e) => e.kind === 'consent' && e.channel === 'sms'), 'and turning DND off records no consent');
  },
  'contacts.dnd.set.ac5': async ({ h, expect }) => {
    const a = await person(h, expect, 'Ada Lovelace', true);
    await marketingReady(h, expect);
    await withdraw(h, expect, { contactId: a.id, channel: 'email', purpose: 'marketing', method: 'unsubscribe-link' }, 'Ada unsubscribes from marketing email');
    const assistant = h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');
    const off = await done(expect, assistant, C.DndSet, { id: a.id, channels: ['email'], on: false }, 'the assistant turns email DND off');
    expect.ok(off.optOuts.some((o) => o.channel === 'email'), `the response names her email opt-out, got ${JSON.stringify(off.optOuts)}`);
    mentions(expect, off.optOuts.map((o) => o.reason).join(' '), ['Ada'], 'and says only Ada can opt back in');
    const mail = await email(h, expect, a, 'marketing');
    expect.equal(mail.status, 'blocked', `marketing email stays blocked: ${mail.statusDetail ?? ''}`);
    const history = await historyOf(h, expect, a.id);
    expect.equal(dndChanges(history, 'email'), [], `her marketing unsubscribe turned no email DND on, so turning it off adds no dnd entry, got ${JSON.stringify(history)}`);
    expect.ok(history.some((e) => e.kind === 'withdrawal' && e.channel === 'email' && e.purpose === 'marketing'), 'her marketing unsubscribe stays a withdrawal');
    expect.ok(!history.some((e) => e.kind === 'consent' && e.channel === 'email'), 'and records no consent for email');
  },
  'contacts.dnd.set.ac6': async ({ h, expect }) => {
    const a = await person(h, expect);
    await texted(h, expect, a, 'STOP');
    const b = await cast(h, expect, 'Bob', { phone: a.phone ?? '' });
    const mark = h.fakes.sms.sent.length;
    const text = await sms(h, expect, b.id, fresh('Hi Bob'));
    expect.equal(text.status, 'blocked', 'the SMS to Bob is blocked by the opt-out on the phone');
    expect.equal(h.fakes.sms.sent.length, mark, 'nothing reaches the SMS provider');
  },
  'contacts.dnd.set.ac7': async ({ h, expect }) => {
    const a = await person(h, expect);
    const sam = rest(h, 'Sam');
    await done(expect, sam, C.DndSet, { id: a.id, channels: ['sms'], on: true }, 'turning DND on for SMS');
    await undoLast(h, expect, sam, a.id, 'undoing');
    expect.equal(await dndOf(h, expect, a.id), [], 'DND is off again');
    const history = await historyOf(h, expect, a.id);
    expect.equal(dndChanges(history, 'sms'), ['on', 'off'], `both changes stay in Ada's consent history as dnd entries, on then off, got ${JSON.stringify(history)}`);
    expect.ok(!history.some((e) => e.kind === 'consent' || e.kind === 'withdrawal'), 'neither shows as a consent or a withdrawal');
  },
} satisfies Bindings;
