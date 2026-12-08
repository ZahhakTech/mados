// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { In } from '../contracts/shared.ts';
import { CAST_SENDER, DOMAIN_TOOLS, E, SENDER_TOOLS, domain, publish, sender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { USER, V, without } from '../_support/messaging.ts';
import { ADMIN, ada, call, done, forbidden, mentions, rest, withRole } from '../_support/steps.ts';

const BROKEN = 'htps:/acme.example/sale';
const TEXT = 'Our spring range is in. Every item ships free this week, and returns stay free for thirty days. Reply to this email with any question.';

async function template(h: Harness, expect: Expect, document: In<typeof E.TemplateCreate>['document'], subject = 'Spring range', who = USER) {
  return done(expect, rest(h, who), E.TemplateCreate, { name: `Check ${Date.now()}`, subject, document }, 'a template');
}

const clean = (href: string) => [
  { type: 'heading', props: { text: 'Spring range' } },
  { type: 'text', props: { text: TEXT } },
  { type: 'button', props: { text: 'See the range', href } },
];

export const uses: BindingFile['uses'] = {
  'email.spam-check.ac1': ['email-templates.create'],
  'email.spam-check.ac2': ['email-templates.create', ...DOMAIN_TOOLS],
  'email.spam-check.ac3': ['email-templates.create'],
  'email.spam-check.ac4': ['email-templates.create', ...SENDER_TOOLS, 'contacts.create', 'conversations.send'],
  'email.spam-check.ac5': ['email-templates.create', 'email-templates.update'],
};

export default {
  'email.spam-check.ac1': async ({ h, expect }) => {
    const t = await template(h, expect, [
      { type: 'image', props: { src: 'https://acme.example/banner.png', width: 600, height: 1800, alt: 'Sale' } },
      { type: 'text', props: { text: 'Sale' } },
      { type: 'button', props: { text: 'Shop', href: BROKEN } },
    ]);
    const result = await done(expect, rest(h, USER), E.SpamCheck, { templateId: t.id }, 'running the spam check');
    expect.ok(result.score >= 0, 'it gives a score');
    const codes = result.warnings.map((w) => w.code);
    expect.ok(codes.includes('broken-link') && codes.includes('image-text-balance'), `it lists the broken link and the image-to-text balance: ${codes.join(', ')}`);
    expect.ok(result.warnings.every((w) => w.fix.length > 0), 'each with a fix');
  },
  'email.spam-check.ac2': async ({ h, expect }) => {
    const d = await domain(h, expect);
    const dmarc = d.records.find((r) => r.kind === 'dmarc');
    if (!dmarc) throw new Error('acme.example has no DMARC record');
    fake(h, 'dns').remove(dmarc.type, dmarc.host);
    await done(expect, rest(h, ADMIN), E.DomainVerify, { id: d.id }, "acme.example's DMARC record fails the check");
    try {
      const t = await template(h, expect, clean('https://acme.example/range'));
      const result = await done(expect, rest(h, USER), E.SpamCheck, { templateId: t.id, from: CAST_SENDER }, 'the check on a template sent from hello@acme.example');
      const auth = result.warnings.find((w) => w.code === 'sender-authentication');
      expect.ok(auth, 'the sender check fails');
      mentions(expect, `${auth?.message ?? ''} ${auth?.fix ?? ''}`, ['DMARC'], 'naming the DMARC record to fix');
    } finally {
      publish(h, d);
      await done(expect, rest(h, ADMIN), E.DomainVerify, { id: d.id }, 'publishing DMARC again');
    }
  },
  'email.spam-check.ac3': async ({ h, expect }) => {
    const t = await template(h, expect, clean('https://acme.example/range'));
    await withRole(h, USER, without('email', ['view']), async () => {
      forbidden(expect, await call(rest(h, USER), E.SpamCheck, { templateId: t.id }), 'a Role without view in Email runs the check');
    });
  },
  'email.spam-check.ac4': async ({ h, expect }) => {
    const subject = 'BUY NOW!!!';
    const t = await template(h, expect, clean('https://acme.example/range'), subject);
    const result = await done(expect, rest(h, USER), E.SpamCheck, { templateId: t.id }, 'running the check');
    expect.ok(result.warnings.some((w) => w.code === 'subject' && !w.blocking), 'it warns about the subject, without blocking');
    await sender(h, expect);
    const a = await ada(h, expect);
    const sent = await done(expect, rest(h, USER), V.Send, { contactId: a.id, channel: 'email', from: CAST_SENDER, subject, body: TEXT }, 'they send it');
    expect.ok(sent.status !== 'blocked' && sent.status !== 'failed', `the email still goes (${sent.status})`);
  },
  'email.spam-check.ac5': async ({ h, expect }) => {
    const t = await template(h, expect, clean(BROKEN));
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const first = await done(expect, assistant, E.SpamCheck, { templateId: t.id }, 'it runs the spam check');
    expect.ok(first.warnings.some((w) => w.code === 'broken-link'), 'the check lists the broken link');
    const fixed = await done(expect, assistant, E.TemplateUpdate, { id: t.id, document: clean('https://acme.example/range') }, 'it fixes what the check lists');
    expect.ok(fixed.version > t.version, 'a new template version exists');
    const again = await done(expect, assistant, E.SpamCheck, { templateId: t.id }, 'it checks again');
    expect.equal(again.warnings, [], 'and its check shows no warnings');
  },
} satisfies Bindings;
