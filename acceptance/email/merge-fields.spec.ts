// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E, SENDER_TOOLS, mailTo, ownSender } from '../_support/email.ts';
import { fake } from '../_support/fakes.ts';
import { USER, without } from '../_support/messaging.ts';
import { ada, done, field, ident, rest, userId, withRole } from '../_support/steps.ts';
import { RUN_TOOLS, live, manual, run, stepLog } from '../_support/workflows.ts';

async function template(h: Harness, expect: Expect, text: string) {
  return done(expect, rest(h, USER), E.TemplateCreate, { name: `Merge ${Date.now()}`, subject: 'Hello', document: [{ type: 'text', props: { text } }] }, 'a template');
}

export const uses: BindingFile['uses'] = {
  'email.templates.merge-fields.ac1': ['email-templates.create', 'contacts.create'],
  'email.templates.merge-fields.ac2': ['email-templates.create', 'email-templates.list'],
  'email.templates.merge-fields.ac3': ['email-templates.create', 'contacts.create', 'custom-fields.list', 'custom-fields.create', ...RUN_TOOLS, ...SENDER_TOOLS],
  'email.templates.merge-fields.ac4': ['email-templates.create', 'contacts.create', 'custom-fields.list', 'custom-fields.create'],
};

export default {
  'email.templates.merge-fields.ac1': async ({ h, expect }) => {
    const t = await template(h, expect, 'Hi {{contact.first_name|there}}');
    const a = await ada(h, expect);
    const forAda = await done(expect, rest(h, USER), E.Render, { id: t.id, contactId: a.id }, 'previewing for Ada');
    expect.ok(forAda.text.includes('Hi Ada'), `the preview reads 'Hi Ada': ${forAda.text}`);
    const nameless = await done(expect, rest(h, USER), E.Render, { id: t.id, values: { 'contact.first_name': '' } }, 'previewing for a Contact with no first name');
    expect.ok(nameless.text.includes('Hi there'), `the preview reads 'Hi there': ${nameless.text}`);
  },
  'email.templates.merge-fields.ac2': async ({ h, expect }) => {
    const t = await template(h, expect, 'Hello');
    await done(expect, rest(h, USER), E.TemplateUpdate, { id: t.id, document: [{ type: 'text', props: { text: 'Your size: {{contact.shoe_size}}' } }] }, 'saving with {{contact.shoe_size}}');
    const saved = (await done(expect, rest(h, USER), E.TemplateList, { limit: 200 }, 'listing templates')).templates.find((x) => x.id === t.id);
    expect.equal(saved?.version, 2, 'the template is saved');
  },
  'email.templates.merge-fields.ac3': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const from = await ownSender(h, expect);
    const a = await ada(h, expect, { fields: { budget: 4321 }, ownerId: userId(h, USER) });
    expect.equal(a.ownerId, userId(h, USER), 'Ada is assigned to Sam, so the Role reaches her');
    const t = await template(h, expect, 'We can work with {{contact.budget|your budget}}.');
    const step = { id: `mail${Date.now().toString(36)}`, kind: 'send', channel: 'email', from: from.address, emailTemplateId: t.id } as const;
    const wf = await withRole(h, USER, 'assigned', () => live(h, expect, 'Budget follow-up', manual([step]), { who: USER, type: 'informational:follow-up' }));
    const mark = fake(h, 'email').sent.length;
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(stepLog(expect, e, step.id, 'the email step').outcome, 'done', `the workflow emails Ada: ${JSON.stringify(stepLog(expect, e, step.id, 'the email step'))}`);
    const mails = mailTo(h, mark, ident(h, 'ada@example.com'));
    expect.equal(mails.length, 1, 'one email reaches Ada');
    const body = `${mails[0]?.subject ?? ''} ${mails[0]?.text ?? ''} ${mails[0]?.html ?? ''}`;
    expect.ok(body.includes('your budget'), `the email says 'your budget': ${body.slice(0, 300)}`);
    expect.ok(!body.includes('4321') && !body.includes('4,321'), "never Ada's Budget value");
  },
  'email.templates.merge-fields.ac4': async ({ h, expect }) => {
    await field(h, expect, 'Budget');
    const a = await ada(h, expect, { fields: { budget: 4321 } });
    const t = await template(h, expect, 'We can work with {{contact.budget|your budget}}.');
    await withRole(h, USER, { ...without('email', []), hiddenFields: ['budget'] }, async () => {
      const preview = await done(expect, rest(h, USER), E.Render, { id: t.id, contactId: a.id }, 'previewing for Ada under a Role that hides Budget');
      expect.ok(preview.text.includes('your budget') && !preview.text.includes('4321') && !preview.html.includes('4321'), "the preview shows 'your budget', not Ada's Budget");
    });
  },
} satisfies Bindings;
