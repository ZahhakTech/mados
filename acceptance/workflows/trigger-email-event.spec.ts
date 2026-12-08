// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { CAST_SENDER, E, MARKETING_TOOLS, SENDER_TOOLS, mailTo, marketingReady, recipient, sender, sent, unsubscribeToken } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { SEND_TOOLS, V } from '../_support/messaging.ts';
import { ADMIN, W, ada, addTag, bob, chain, done, draft, enrolled, enrollmentsOf, get, key, live, manual, poll, rest, run, settle, trigger } from '../_support/workflows.ts';
import { call, refused } from '../_support/steps.ts';
import { listening, viewOnlyAddsTrigger } from './helpers-triggers.ts';
import { inAnSms, leadsTo, triggerLink } from '../marketing/trigger-links-support.ts';

const T = W.TRIGGERS;
const LISTEN = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'];
const TEMPLATE = [...SENDER_TOOLS, 'email-templates.create', 'workflows.enrol', 'contacts.create'];
const PRICING = 'https://acme.example/pricing';

async function welcome(h: Harness, expect: Expect) {
  return done(
    expect,
    rest(h, ADMIN),
    E.TemplateCreate,
    {
      name: `Welcome ${key('t')}`,
      subject: 'Welcome to Acme',
      document: [
        { type: 'text', props: { text: 'Welcome aboard.' } },
        { type: 'button', props: { label: 'pricing', href: PRICING } },
      ],
    },
    "adding the email template 'Welcome'",
  );
}

async function sendTemplate(h: Harness, expect: Expect, templateId: string, contactId: string, address: string): Promise<string> {
  await sender(h, expect);
  const mark = fake(h, 'email').sent.length;
  const step = { id: key('email'), kind: 'send' as const, channel: 'email' as const, from: CAST_SENDER, emailTemplateId: templateId };
  const wf = await live(h, expect, `Welcome email ${key('w')}`, manual([step]));
  await run(h, expect, wf.id, contactId, {}, (e) => e.status !== 'active');
  const captured = await poll(async () => mailTo(h, mark, address)[0] ?? null, 'the template email at the fake provider');
  return captured.id;
}

export const uses: BindingFile['uses'] = {
  'workflows.trigger.email-event.ac1': [...LISTEN, ...TEMPLATE, 'email.events.receive'],
  'workflows.trigger.email-event.ac2': ['workflows.create', 'workflows.get'],
  'workflows.trigger.email-event.ac4': [...LISTEN, ...SENDER_TOOLS, 'contacts.create', 'conversations.send', 'email-logs.list', 'email-events.list', 'email.events.receive'],
  'workflows.trigger.email-event.ac5': [...LISTEN, ...SENDER_TOOLS, ...MARKETING_TOOLS, 'contacts.create', 'conversations.send', 'email-logs.list', 'email.unsubscribe'],
  'workflows.trigger.email-event.ac6': [...LISTEN, ...TEMPLATE, 'email.events.receive'],
  'workflows.trigger.email-event.ac3': [...LISTEN, 'email-templates.create', 'email-templates.delete'],
  'workflows.trigger.email-event.ac7': [...LISTEN, ...SEND_TOOLS, 'links.create', 'links.get', 'contacts.create', 'conversations.send'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.trigger.email-event.ac1': async ({ h, expect }) => {
    const template = await welcome(h, expect);
    const wf = await listening(h, expect, 'Hot prospects', trigger(T.emailClicked, { templateId: template.id, link: 'pricing' }));
    const address = `ada-${key('e')}@example.com`;
    const a = await ada(h, expect, { email: address });
    const providerId = await sendTemplate(h, expect, template.id, a.id, address);
    await fake(h, 'email').report(providerId, 'clicked', { url: PRICING });
    await enrolled(h, expect, wf.id, a.id, "Ada enrolled in 'Hot prospects' by her click");
  },

  'workflows.trigger.email-event.ac2': async ({ h, expect }) => {
    await viewOnlyAddsTrigger(h, expect, 'Hot prospects', trigger(T.emailClicked, { link: 'pricing' }));
  },

  'workflows.trigger.email-event.ac3': async ({ h, expect }) => {
    const template = await welcome(h, expect);
    const w = await draft(h, expect, 'Hot prospects', chain([trigger(T.emailClicked, { templateId: template.id, link: 'pricing' })], [addTag(`hot-${key('t')}`)]), { who: ADMIN });
    await done(expect, rest(h, ADMIN), E.TemplateDelete, { id: template.id }, "deleting the template 'Welcome' the trigger filters on");
    const text = refused(expect, await call(rest(h, ADMIN), W.WorkflowPublish, { id: w.id }), 'invalid_input', 'publishing the draft whose trigger filters on the deleted template');
    expect.ok(/trigger/i.test(text) && /template/i.test(text), `the error names the trigger filter: ${text}`);
    expect.equal((await get(h, expect, w.id, ADMIN)).liveVersion, null, 'no version is made');
  },

  'workflows.trigger.email-event.ac4': async ({ h, expect }) => {
    const wf = await listening(h, expect, 'Engaged', trigger(T.emailOpened, { humanOnly: true }));
    const address = `bob-${key('e')}@example.com`;
    const b = await bob(h, expect, { email: address });
    const record = await sent(h, expect, b.id, address);
    await fake(h, 'email').report(record.providerId, 'opened', { scanner: true });
    const events = await poll(async () => {
      const list = await done(expect, rest(h, ADMIN), E.EventList, { emailId: record.id }, 'reading the email events');
      const opened = list.events.filter((e) => e.type === 'opened');
      return opened.length ? opened : null;
    }, 'the open in the email events');
    expect.ok(events.every((e) => e.automated), 'the open is recorded as automatic');
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect.equal((await enrollmentsOf(h, expect, wf.id, b.id)).length, 0, 'Bob is not enrolled');
  },

  'workflows.trigger.email-event.ac5': async ({ h, expect }) => {
    await marketingReady(h, expect);
    const wf = await listening(h, expect, 'Unsubscribed', trigger(T.emailUnsubscribed));
    const address = `ada-${key('e')}@example.com`;
    const a = await ada(h, expect, { email: address });
    const mark = fake(h, 'email').sent.length;
    await sent(h, expect, a.id, address, ADMIN, { purpose: 'marketing' });
    const captured = await poll(async () => mailTo(h, mark, address)[0] ?? null, 'the marketing email');
    await done(expect, recipient(h), E.Unsubscribe, { token: unsubscribeToken(expect, captured) }, 'Ada unsubscribes in one click');
    await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her unsubscribe');
    const later = await done(
      expect,
      rest(h, ADMIN),
      V.Send,
      { contactId: a.id, channel: 'email', from: CAST_SENDER, subject: 'Spring news', body: 'Our spring offer', purpose: 'marketing' },
      'a later marketing email to Ada',
    );
    expect.equal(later.status, 'blocked', 'every later marketing email to her is blocked');
  },

  'workflows.trigger.email-event.ac6': async ({ h, expect }) => {
    const template = await welcome(h, expect);
    const wf = await listening(h, expect, 'Hot prospects', trigger(T.emailClicked, { templateId: template.id, link: 'pricing' }), [
      { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' } },
    ]);
    const address = `ada-${key('e')}@example.com`;
    const a = await ada(h, expect, { email: address });
    const providerId = await sendTemplate(h, expect, template.id, a.id, address);
    await fake(h, 'email').report(providerId, 'clicked', { url: PRICING });
    const first = await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her first click');
    await settle(h, expect, first.id, (e) => e.waitingOn !== null, 'her Enrollment to wait');
    await fake(h, 'email').report(providerId, 'clicked', { url: PRICING });
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    const all = await enrollmentsOf(h, expect, wf.id, a.id);
    expect.equal(all.filter((e) => e.status === 'active').length, 1, 'she has one active Enrollment');
  },
  'workflows.trigger.email-event.ac7': async ({ h, expect }) => {
    const link = await triggerLink(h, expect, 'spring-offer', 'https://acme.example/spring-offer');
    const wf = await listening(h, expect, `Offer clicked ${key('w')}`, trigger(T.linkClicked, { linkId: link.id }));
    const b = await bob(h, expect);
    const own = await inAnSms(h, expect, b, link);
    expect.equal(await leadsTo(h, own), 'https://acme.example/spring-offer', 'Bob clicking it in the SMS reaches the offer');
    await enrolled(h, expect, wf.id, b.id, "Bob enrolled in 'Offer clicked'");
  },
} satisfies Bindings;
