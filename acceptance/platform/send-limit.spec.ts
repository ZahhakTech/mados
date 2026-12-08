// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, OWNER, P, USER, account, as, connect, listedForApproval, waits } from '../_support/platform.ts';
import { CAST_SENDER, SENDER_TOOLS, mailTo, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { ACCOUNT_TOOLS, V, channelAccount } from '../_support/messaging.ts';
import { C, ada, bob, call, done, forbidden, mentions, poll, refused } from '../_support/steps.ts';
import { W, chain, enrolled, key, save, settle, trigger } from '../_support/workflows.ts';
import { AGENT_RUN_TOOLS, agentRun, aiToolCalls, approvalsText, sendLimitOn } from '../workflows/helpers-logic.ts';
import { LIMITED_TOOLS, limitedLive, waitingAbout } from '../workflows/helpers-limits.ts';
import { smsFrom } from '../workflows/helpers-build.ts';
import { freshPhone } from '../_support/messaging.ts';
import { form, publishForm, submissions, submit, visitor } from '../_support/sites.ts';
import * as E from '../contracts/email.ts';

async function textBob(h: Harness, expect: Expect, d: Parameters<typeof call>[0]) {
  const b = await bob(h, expect);
  const number = await channelAccount(h, expect, 'Acme main number');
  return call(d, V.Send, { contactId: b.id, channel: 'sms', channelAccountId: number.id, body: 'Hello Bob' });
}

const off = (h: Harness, expect: Expect, who = ADMIN, subAccount: string | null = 'Acme') =>
  done(expect, as(h, who, subAccount), P.SendLimitSet, { limit: 'off' }, 'turning the Send limit off again');

const emails = (contactId: string, to: string | undefined, subject: string) => [
  { tool: 'conversations.send', input: { contactId, channel: 'email', ...(to === undefined ? {} : { to }), subject, body: `${subject}, as you asked.` } },
  { text: 'Done.' },
];

async function leave(h: Harness, expect: Expect, e: { id: string; status: string }): Promise<void> {
  if (e.status !== 'active') return;
  const out = await call(as(h, ADMIN), W.EnrollmentRemove, { ids: [e.id] });
  expect.ok(out.ok, `Ada leaves the waiting run: ${JSON.stringify(out).slice(0, 200)}`);
}

async function mailedSince(h: Harness, mark: number, address: string): Promise<number> {
  await h.engine?.settle();
  return h.fakes.email.sent.slice(mark).filter((m) => m.to.includes(address)).length;
}

export const uses: BindingFile['uses'] = {
  'platform.send-limit.set.ac1': ['activity-log.list'],
  'platform.send-limit.set.ac4': ['grants.create', 'contacts.create', 'conversations.send', 'email.send', 'approvals.list', ...ACCOUNT_TOOLS, ...SENDER_TOOLS],
  'platform.send-limit.set.ac7': ['grants.create', 'contacts.create', 'conversations.send', 'approvals.list', ...ACCOUNT_TOOLS],
  'platform.send-limit.set.ac2': [...AGENT_RUN_TOOLS, 'contacts.create', 'conversations.send'],
  'platform.send-limit.set.ac3': [...AGENT_RUN_TOOLS, 'contacts.create', 'conversations.send'],
  'platform.send-limit.set.ac5': [...AGENT_RUN_TOOLS, 'contacts.create', 'contacts.update', 'conversations.send'],
  'platform.send-limit.set.ac8': [...LIMITED_TOOLS, ...ACCOUNT_TOOLS, 'workflows.update', 'workflows.enrollments.list', 'workflows.enrollments.get', 'sites.forms.create', 'sites.forms.update', 'sites.forms.submit', 'sites.submissions.list'],
};

async function refers(h: Harness, expect: Expect, formId: string, friend: string): Promise<string> {
  const email = `referrer.${key('r')}@example.com`;
  expect.done(await submit(visitor(h), formId, { email, friendPhone: friend }), `a visitor referring ${friend}`);
  const found = await poll(async () => (await submissions(h, expect, formId)).submissions.find((x) => JSON.stringify(x).includes(email)) ?? null, 'the referral');
  const contactId = (found as { contactId?: string | null }).contactId ?? '';
  expect.ok(contactId !== '', `the referral made a Contact (${JSON.stringify(found).slice(0, 200)})`);
  return contactId;
}

async function textedSince(h: Harness, mark: number, number: string): Promise<number> {
  await h.engine?.settle();
  return h.fakes.sms.sent.slice(mark).filter((m) => m.to === number).length;
}

export default {
  'platform.send-limit.set.ac1': async ({ h, expect }) => {
    try {
      const set = await done(expect, as(h, ADMIN), P.SendLimitSet, { limit: 'on' }, 'the Admin turning the Send limit on');
      expect.equal({ level: set.level, limit: set.limit }, { level: 'sub-account', limit: 'on' }, 'Settings shows it on');
      expect.ok(set.note.length > 0, 'with a note on when to use it');
      const read = await done(expect, as(h, ADMIN), P.SendLimitGet, {}, 'reading it back');
      expect.equal(read.subAccount, 'on', "Acme's limit is on");
      const log = await done(expect, as(h, ADMIN), P.ActivityList, { action: P.SendLimitSet.name, limit: 1 }, 'the change in the log');
      expect.equal(log.entries[0]?.principal, { kind: 'user', id: h.world.user(ADMIN).id }, 'the Activity log names the Admin');
    } finally {
      await off(h, expect);
    }
  },

  'platform.send-limit.set.ac6': async ({ h, expect }) => {
    await done(expect, as(h, ADMIN), P.SendLimitSet, { limit: 'on' }, "turning Acme's Send limit on");
    try {
      forbidden(expect, await call(as(h, USER), P.SendLimitSet, { limit: 'off' }), 'Sam turning it off');
    } finally {
      await off(h, expect);
    }
  },

  'platform.send-limit.set.ac4': async ({ h, expect }) => {
    await sender(h, expect);
    await done(expect, as(h, ADMIN), P.SendLimitSet, { limit: 'on' }, "turning Acme's Send limit on");
    try {
      const { driver } = await connect(h, expect, USER, { access: 'full' });
      const id = waits(expect, await textBob(h, expect, driver), 'the assistant texting Bob');
      await listedForApproval(h, expect, id);
      const sam = h.world.user(USER).email;
      const mark = fake(h, 'email').sent.length;
      const input = { to: sam, from: CAST_SENDER, subject: 'Your summary', text: 'Here is the summary you asked for.', purpose: 'informational:account' };
      await done(expect, driver, E.EmailSend, input, 'the assistant emailing Sam');
      await poll(async () => mailTo(h, mark, sam)[0] ?? null, 'the email to Sam, a User of Acme, going at once');
    } finally {
      await off(h, expect);
    }
  },

  'platform.send-limit.set.ac7': async ({ h, expect }) => {
    await done(expect, account(h, OWNER), P.SendLimitSet, { limit: 'on' }, "Harbor turning the Send limit on");
    try {
      const { driver } = await connect(h, expect, USER, { access: 'full', sendLimit: 'off' });
      const id = waits(expect, await textBob(h, expect, driver), 'the assistant texting Bob');
      await listedForApproval(h, expect, id);
    } finally {
      await off(h, expect, OWNER, null);
    }
  },

  'platform.send-limit.set.ac9': async ({ h, expect }) => {
    const outcome = await call(as(h, ADMIN), P.SendLimitSet, { limit: 'sometimes' } as never);
    mentions(expect, refused(expect, outcome, 'invalid_input', 'a value other than on or off through REST', 'limit'), ['on', 'off'], 'the error names the allowed values');
    expect.equal((await done(expect, as(h, ADMIN), P.SendLimitGet, {}, 'reading it')).subAccount === 'on', false, 'nothing changes');
  },

  'platform.send-limit.set.ac2': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const stored = a.email ?? '';
    await sendLimitOn(h, expect, async () => {
      const mark = h.fakes.email.sent.length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['conversations.send'], emails(a.id, undefined, 'Your booking'));
      const send = aiToolCalls(e, stepId).find((c) => c.tool === 'conversations.send');
      expect.equal([send?.ok, send?.approvalId ?? null], [true, null], `the email to her stored address goes without approval: ${JSON.stringify(aiToolCalls(e, stepId))}`);
      const sent = await poll(async () => ((await mailedSince(h, mark, stored)) > 0 ? true : null), `the email reaching ${stored}`, 20_000);
      expect.ok(sent, 'the email is sent');
    });
  },

  'platform.send-limit.set.ac3': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const other = `other.${Date.now().toString(36)}@example.com`;
    await sendLimitOn(h, expect, async () => {
      const mark = h.fakes.email.sent.length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['conversations.send'], emails(a.id, other, 'Your file'));
      try {
        const send = aiToolCalls(e, stepId).find((c) => c.tool === 'conversations.send');
        expect.ok(send?.approvalId, `the email to ${other} waits for a person: ${JSON.stringify(aiToolCalls(e, stepId))}`);
        expect.ok((await approvalsText(h, expect)).includes(send?.approvalId ?? 'none'), 'in the Approvals list');
        expect.equal(await mailedSince(h, mark, other), 0, 'nothing reaches it meanwhile');
      } finally {
        await leave(h, expect, e);
      }
    });
  },

  'platform.send-limit.set.ac8': async ({ h, expect }) => {
    const referral = await publishForm(h, expect, await form(h, expect, 'Refer a friend', [
      { key: 'email', label: 'Email', type: 'email', mapTo: 'contact.email', required: true },
      { key: 'friendPhone', label: "Your friend's number", type: 'phone' },
    ]));
    const step = { ...(await smsFrom(h, expect, 'A friend thought you would like our spring offer.')), address: '{{trigger.answers.friendPhone}}' };
    const definition = chain([trigger(W.TRIGGERS.formSubmitted, { formId: referral.id })], [step]);
    const { workflow } = await limitedLive(h, expect, `Referrals ${key('w')}`, definition);
    const friend = freshPhone();
    const mark = h.fakes.sms.sent.length;
    const first = await refers(h, expect, referral.id, friend);
    const waiting = await settle(h, expect, (await enrolled(h, expect, workflow.id, first, 'the referrer enrolled')).id, (e) => e.status !== 'active' || e.waitingOn !== null, 'the Enrollment reaching the text');
    expect.equal(waiting.waitingOn?.kind, 'approval', `the text to the friend waits for a person's approval (${JSON.stringify({ status: waiting.status, waitingOn: waiting.waitingOn, last: waiting.log.at(-1) })})`);
    expect.equal((await waitingAbout(h, expect, [friend])).length, 1, 'it waits in the Approvals list, naming the number');
    expect.equal(await textedSince(h, mark, friend), 0, 'nothing reaches the friend meanwhile');
    await save(h, expect, workflow.id, definition);
    await done(expect, as(h, USER), W.WorkflowPublish, { id: workflow.id }, 'Sam republishing the workflow');
    const other = freshPhone();
    const later = await refers(h, expect, referral.id, other);
    const after = await settle(h, expect, (await enrolled(h, expect, workflow.id, later, 'the next referrer enrolled')).id, (e) => e.status !== 'active', 'the next Enrollment to finish');
    expect.equal(after.waitingOn, null, 'the next text waits for no one');
    expect.equal(await poll(async () => ((await textedSince(h, mark, other)) > 0 ? 1 : null), 'the text reaching the second friend', 20_000).catch(() => 0), 1, 'once a person republished it, the text goes');
  },

  'platform.send-limit.set.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const changed = `new.${Date.now().toString(36)}@example.com`;
    await sendLimitOn(h, expect, async () => {
      const mark = h.fakes.email.sent.length;
      const { e, stepId } = await agentRun(h, expect, a.id, ['contacts.update', 'conversations.send'], [
        { tool: 'contacts.update', input: { id: a.id, email: changed } },
        ...emails(a.id, undefined, 'Your new address'),
      ]);
      try {
        const calls = aiToolCalls(e, stepId);
        const now = await done(expect, as(h, ADMIN), C.ContactGet, { id: a.id }, 'reading Ada');
        expect.equal(now.email, changed, `it changed Ada's email during the run: ${JSON.stringify({ calls, status: e.status, waitingOn: e.waitingOn, last: e.log.at(-1) }).slice(0, 1200)}`);
        const send = calls.find((c) => c.tool === 'conversations.send');
        const waiting = e.status === 'active' && e.waitingOn?.kind === 'approval';
        expect.ok(waiting || Boolean(send?.approvalId), `the email to ${changed} waits for a person's approval: ${JSON.stringify({ status: e.status, waitingOn: e.waitingOn, calls })}`);
        expect.ok((await approvalsText(h, expect)).includes('conversations.send'), 'it waits in the Approvals list');
        expect.equal(await mailedSince(h, mark, changed), 0, 'nothing reaches the new address meanwhile');
      } finally {
        await leave(h, expect, e);
      }
    });
  },
} satisfies Bindings;
