// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import * as B from '../contracts/brands.ts';
import { E, byAssistant } from '../_support/email.ts';
import { USER, without } from '../_support/messaging.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, call, done, forbidden, mentions, refused, rest, undoLast, withRole } from '../_support/steps.ts';
import { ASK_TOOLS, askFor } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';

type Template = Awaited<ReturnType<typeof template>>;

const doc = (button = 'Shop now') => [
  { type: 'heading', props: { text: 'Welcome' } },
  { type: 'text', props: { text: 'Thanks for joining us. Here is what to expect each month.' } },
  { type: 'button', props: { text: button, href: 'https://acme.example/shop' } },
];

let made = 0;

async function template(h: Harness, expect: Expect, who = USER) {
  return done(expect, rest(h, who), E.TemplateCreate, { name: `Welcome ${++made} ${Date.now()}`, subject: 'Welcome', document: doc() }, `${who} creates a template`);
}

async function listed(h: Harness, expect: Expect, id: string): Promise<Template | undefined> {
  return (await done(expect, rest(h, USER), E.TemplateList, { limit: 200 }, 'listing templates')).templates.find((t) => t.id === id);
}

export const uses: BindingFile['uses'] = {
  'email.templates.edit.ac6': ['brands.update', 'email-templates.render', 'activity-log.undo'],
  'email.templates.edit.ac8': ['email-templates.render'],
  'email.templates.edit.ac7': [...ASK_TOOLS, 'email-templates.create', 'email-templates.list'],
};


export default {
  'email.templates.edit.ac1': async ({ h, expect }) => {
    const t = await template(h, expect);
    expect.equal(t.version, 1, 'version 1 exists');
    const covered = new Set(t.checks.map((c) => `${c.device} ${c.mode}`));
    expect.equal([...covered].sort(), ['desktop dark', 'desktop light', 'mobile dark', 'mobile light'], 'it is checked on desktop and mobile, in light and dark mode');
    expect.ok(new Set(t.checks.map((c) => c.client)).size >= 2, 'for the main mail apps');
    expect.ok(t.checks.every((c) => c.passed), `and passes every check: ${JSON.stringify(t.checks.filter((c) => !c.passed))}`);
  },
  'email.templates.edit.ac2': async ({ h, expect }) => {
    await withRole(h, USER, without('email', ['create']), async () => {
      forbidden(expect, await call(rest(h, USER), E.TemplateCreate, { name: 'Not saved', document: doc() }), 'a Role without create in Email creates a template');
    });
    expect.ok(!(await done(expect, rest(h, ADMIN), E.TemplateList, { limit: 200 }, 'listing')).templates.some((t) => t.name === 'Not saved'), 'nothing is saved');
  },
  'email.templates.edit.ac3': async ({ h, expect }) => {
    const t = await template(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const bad = [...doc(), { type: 'marquee', props: { text: 'Sale' } }];
    const message = refused(expect, await call(assistant, E.TemplateUpdate, { id: t.id, document: bad }), 'invalid_input', 'it writes a component outside the email-safe set', 'document');
    mentions(expect, message, ['marquee'], 'the refusal names the component');
    expect.equal((await listed(h, expect, t.id))?.version, 1, 'version 1 stays');
  },
  'email.templates.edit.ac4': async ({ h, expect }) => {
    const t = await template(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const changed = await done(expect, assistant, E.TemplateUpdate, { id: t.id, document: doc('Start here') }, 'it changes the button text');
    expect.equal(changed.version, 2, 'version 2 exists');
    await byAssistant(h, expect, t.id, USER, 'the change');
  },
  'email.templates.edit.ac5': async ({ h, expect }) => {
    const t = await template(h, expect);
    await done(expect, rest(h, USER), E.TemplateUpdate, { id: t.id, document: doc('Start here') }, 'version 2 changes the button text');
    const restored = await done(expect, rest(h, USER), E.TemplateRestore, { id: t.id, version: 1 }, 'they restore version 1');
    expect.equal(restored.document, t.document, 'the template matches version 1');
    expect.equal(restored.version, 3, 'and version 3 records the restore');
  },
  'email.templates.edit.ac6': async ({ h, expect }) => {
    const t = await template(h, expect, ADMIN);
    expect.ok(t.usesBrandStyles, "the template uses the Brand's styles");
    const brand = h.world.brand('Harbor Digital');
    const owner = rest(h, OWNER, null);
    await done(expect, owner, B.BrandUpdate, { id: brand.id, colours: { primary: '#0a7d3b' } }, "the Brand's main colour changes");
    try {
      const preview = await done(expect, rest(h, ADMIN), E.Render, { id: t.id }, 'they preview the template');
      expect.ok(preview.html.toLowerCase().includes('#0a7d3b'), 'the button shows the new colour');
    } finally {
      await undoLast(h, expect, owner, brand.id, 'giving the Brand its colour back');
    }
  },
  'email.templates.edit.ac8': async ({ h, expect }) => {
    const t = await template(h, expect);
    expect.refused(await call(rest(h, BIRCH_ADMIN, 'Birch'), E.Render, { id: t.id }), 'not_found', 'the Admin of Birch opens it by id');
  },
  'email.templates.edit.ac7': async ({ h, expect }) => {
    await funded(h, expect);
    const name = `Welcome ${Date.now().toString(36)}`;
    const mark = h.fakes.email.sent.length;
    const asked = await askFor(h, expect, USER, "Write a welcome email in our Brand's style", [{ tool: 'email-templates.create', input: { name, subject: 'Welcome to Acme', document: doc(), usesBrandStyles: true } }], { context: { screen: 'email-templates' } });
    const card = asked.message.previews.find((c) => c.tool === 'email-templates.create' && c.status === 'open');
    const made = asked.message.toolCalls.find((c) => c.tool === 'email-templates.create' && c.ok);
    const saved = made ? (await done(expect, rest(h, USER), E.TemplateList, { limit: 200 }, 'listing templates')).templates.find((t) => t.name === name) : undefined;
    expect.ok(card !== undefined || saved !== undefined, `a draft template appears for the User to review: ${JSON.stringify({ previews: asked.message.previews, calls: asked.message.toolCalls }).slice(0, 600)}`);
    expect.equal(h.fakes.email.sent.length, mark, 'nothing is sent');
  },
} satisfies Bindings;
