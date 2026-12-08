// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { E } from '../_support/email.ts';
import { USER, without } from '../_support/messaging.ts';
import { call, done, forbidden, rest, undoLast, withRole } from '../_support/steps.ts';

let made = 0;

const footer = (line: string) => [{ type: 'footer', props: { text: line } }];

async function placed(h: Harness, expect: Expect) {
  const n = ++made;
  const sam = rest(h, USER);
  const block = await done(expect, sam, E.BlockCreate, { name: `Footer ${n} ${Date.now()}`, document: footer(`1 Old Street ${n}`) }, 'adding the footer block');
  const templates = [];
  for (let i = 1; i <= 12; i++) {
    templates.push(
      await done(
        expect,
        sam,
        E.TemplateCreate,
        { name: `Uses footer ${n}.${i} ${Date.now()}`, document: [{ type: 'text', props: { text: 'Hello' } }, { type: 'block', props: { blockId: block.id } }] },
        `template ${i} of 12 with the footer`,
      ),
    );
  }
  return { block, templates, oldLine: `1 Old Street ${n}`, newLine: `2 New Street ${n}` };
}

async function shows(h: Harness, expect: Expect, templateId: string, text: string): Promise<boolean> {
  return (await done(expect, rest(h, USER), E.Render, { id: templateId }, 'rendering a template')).html.includes(text);
}

const RENDER = ['email-templates.create', 'email-templates.render'];

export const uses: BindingFile['uses'] = {
  'email.templates.global-block.ac1': [...RENDER],
  'email.templates.global-block.ac2': [...RENDER],
  'email.templates.global-block.ac3': [...RENDER],
  'email.templates.global-block.ac4': [...RENDER],
  'email.templates.global-block.ac5': [...RENDER, 'activity-log.undo'],
};

export default {
  'email.templates.global-block.ac1': async ({ h, expect }) => {
    const { block, templates, newLine } = await placed(h, expect);
    const changed = await done(expect, rest(h, USER), E.BlockUpdate, { id: block.id, document: footer(newLine) }, 'changing the address line');
    expect.equal(changed.usedBy.length, 12, 'they are told 12 templates use it');
    expect.equal(changed.templatesUpdated, 12, 'and the change reached 12');
    for (const t of templates) expect.ok(await shows(h, expect, t.id, newLine), `${t.name} shows the new line`);
  },
  'email.templates.global-block.ac2': async ({ h, expect }) => {
    const { block, templates, oldLine, newLine } = await placed(h, expect);
    const [detached, ...others] = templates;
    if (!detached) throw new Error('no templates');
    await done(expect, rest(h, USER), E.TemplateUpdate, { id: detached.id, detachBlockIds: [block.id] }, 'one template detaches its footer');
    const changed = await done(expect, rest(h, USER), E.BlockUpdate, { id: block.id, document: footer(newLine) }, 'the footer block changes');
    expect.equal(changed.templatesUpdated, 11, 'the change reaches 11 templates');
    expect.ok((await shows(h, expect, detached.id, oldLine)) && !(await shows(h, expect, detached.id, newLine)), 'the detached template keeps its own footer');
    for (const t of others) expect.ok(await shows(h, expect, t.id, newLine), `${t.name} changes`);
  },
  'email.templates.global-block.ac3': async ({ h, expect }) => {
    const { block, templates, oldLine } = await placed(h, expect);
    await done(expect, rest(h, USER), E.BlockDelete, { id: block.id }, 'deleting the footer block');
    for (const t of templates) expect.ok(await shows(h, expect, t.id, oldLine), `${t.name} keeps its footer`);
  },
  'email.templates.global-block.ac4': async ({ h, expect }) => {
    const { block, templates, oldLine } = await placed(h, expect);
    await withRole(h, USER, without('email', ['edit']), async () => {
      forbidden(expect, await call(rest(h, USER), E.BlockUpdate, { id: block.id, document: footer('Changed') }), 'a Role without edit in Email changes the footer');
    });
    expect.ok(await shows(h, expect, templates[0]?.id ?? '', oldLine), 'nothing changes');
  },
  'email.templates.global-block.ac5': async ({ h, expect }) => {
    const { block, templates, oldLine, newLine } = await placed(h, expect);
    await done(expect, rest(h, USER), E.BlockUpdate, { id: block.id, document: footer(newLine) }, 'changing the footer');
    await undoLast(h, expect, rest(h, USER), block.id, 'undoing the change');
    for (const t of templates) expect.ok(await shows(h, expect, t.id, oldLine), `${t.name} shows the old footer again`);
  },
} satisfies Bindings;
