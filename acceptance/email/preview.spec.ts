// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, MAILBOX_TOOLS, SAM_MAILBOX, SENDER_TOOLS, emailEvents, mailbox, mailTo, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { USER, without } from '../_support/messaging.ts';
import { ada, call, done, forbidden, poll, rest, withRole, ident } from '../_support/steps.ts';

async function welcome(h: Harness, expect: Expect) {
  return done(
    expect,
    rest(h, USER),
    E.TemplateCreate,
    { name: `Welcome ${Date.now()}`, subject: 'Welcome {{contact.first_name|there}}', document: [{ type: 'heading', props: { text: 'Welcome, {{contact.first_name|there}}' } }, { type: 'text', props: { text: 'Glad you are here.' } }] },
    'a welcome template',
  );
}

export const uses: BindingFile['uses'] = {
  'email.templates.preview.ac1': ['email-templates.create', 'email-health.get', ...SENDER_TOOLS, ...MAILBOX_TOOLS],
  'email.templates.preview.ac2': ['email-templates.create', 'contacts.create', ...SENDER_TOOLS],
  'email.templates.preview.ac3': ['email-templates.create', 'contacts.create'],
  'email.templates.preview.ac4': ['email-templates.create'],
  'email.templates.preview.ac5': ['email-templates.create', ...SENDER_TOOLS],
};

export default {
  'email.templates.preview.ac1': async ({ h, expect }) => {
    await sender(h, expect);
    await mailbox(h, expect);
    const t = await welcome(h, expect);
    const sentBefore = (await done(expect, rest(h, 'Acme Admin'), E.HealthGet, {}, 'sending health before')).domains.reduce((n, d) => n + d.sent, 0);
    const since = new Date();
    const mark = fake(h, 'email').sent.length;
    const out = await done(expect, rest(h, USER), E.SendTest, { id: t.id, to: [SAM_MAILBOX] }, 'Sam sends himself a test');
    expect.ok(out.emails.length === 1 && out.emails.every((e) => e.test), 'it is marked as a test');
    const got = await poll(async () => (mailTo(h, mark, SAM_MAILBOX).length ? mailTo(h, mark, SAM_MAILBOX) : null), 'the test at the fake provider');
    expect.equal(got.length, 1, 'the fake email provider receives one email');
    expect.equal(await emailEvents(h, since), [], 'no workflow event records it');
    const sentAfter = (await done(expect, rest(h, 'Acme Admin'), E.HealthGet, {}, 'sending health after')).domains.reduce((n, d) => n + d.sent, 0);
    expect.equal(sentAfter, sentBefore, 'and no statistics count it');
  },
  'email.templates.preview.ac2': async ({ h, expect }) => {
    await sender(h, expect);
    const t = await welcome(h, expect);
    const mark = fake(h, 'email').sent.length;
    const out = await done(expect, rest(h, USER), E.SendTest, { id: t.id, to: [ident(h, 'ada@example.com')] }, 'a test to ada@example.com');
    expect.ok(out.emails.length === 1 && out.emails.every((e) => e.test), 'it is marked as a test');
    const got = await poll(async () => (mailTo(h, mark, ident(h, 'ada@example.com')).length ? mailTo(h, mark, ident(h, 'ada@example.com')) : null), 'the test at the fake provider');
    expect.equal(got.length, 1, 'the fake email provider receives one email');
  },
  'email.templates.preview.ac3': async ({ h, expect }) => {
    const t = await welcome(h, expect);
    const a = await ada(h, expect);
    const preview = await done(expect, rest(h, USER), E.Render, { id: t.id, contactId: a.id, device: 'mobile', mode: 'dark' }, 'previewing on mobile in dark mode for Ada');
    expect.ok(preview.html.includes('Ada'), "the preview shows Ada's name");
    expect.equal({ device: preview.device, mode: preview.mode }, { device: 'mobile', mode: 'dark' }, 'in the dark-mode colours on mobile');
  },
  'email.templates.preview.ac4': async ({ h, expect }) => {
    const t = await welcome(h, expect);
    await withRole(h, USER, without('email', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), E.Render, { id: t.id }), 'a Role without view in Email previews it');
    });
  },
  'email.templates.preview.ac5': async ({ h, expect }) => {
    await sender(h, expect);
    const t = await welcome(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const out = await done(expect, assistant, E.SendTest, { id: t.id, to: [h.world.user(USER).email] }, "the assistant sends Sam a test");
    expect.ok(out.emails.length === 1 && out.emails[0]?.test === true, 'the test goes without approval, because Sam is a User of Acme');
  },
} satisfies Bindings;
