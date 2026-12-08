// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { ADMIN, R, X, call, done, fresh, loggedBy, mentions, properties, refused, rest, staff, undoLast } from '../_support/crm.ts';
import type { Out } from '../contracts/shared.ts';
import { menu, noObjects } from './helpers.ts';

async function propertiesTemplate(h: Harness, expect: Expect): Promise<Out<typeof X.TemplateList>['templates'][number]> {
  const list = await done(expect, rest(h, ADMIN), X.TemplateList, {}, 'listing the templates');
  const found = list.templates.find((t) => t.plural === 'Properties') ?? list.templates.find((t) => /propert/i.test(t.name));
  if (!found) throw new Error(`no properties template among ${list.templates.map((t) => t.name).join(', ')}`);
  return found;
}

export const uses: BindingFile['uses'] = {
  'custom-objects.template.ac1': ['custom-objects.list', 'custom-objects.delete', 'records.link-labels.get'],
  'custom-objects.template.ac2': ['custom-objects.list'],
  'custom-objects.template.ac3': ['custom-objects.list', 'custom-objects.delete'],
  'custom-objects.template.ac5': ['custom-objects.list', 'activity-log.undo'],
};

export default {
  'custom-objects.template.ac1': async ({ h, expect }) => {
    await noObjects(h, expect);
    const template = await propertiesTemplate(h, expect);
    const admin = rest(h, ADMIN);
    const preview = await done(expect, admin, X.ObjectCreate, { templateId: template.id, preview: true }, 'the preview');
    expect.equal([preview.object, preview.preview.clashes], [null, []], 'the preview writes nothing and has no clash');
    expect.equal((await menu(h, expect)).length, 0, 'nothing is created before the confirm');
    const made = await done(expect, admin, X.ObjectCreate, { templateId: template.id }, 'confirming the preview');
    const o = made.object;
    expect.ok(o !== null && o.plural === 'Properties', "'Properties' exists");
    if (!o) return;
    expect.ok(template.fields.every((f) => o.fields.some((g) => g.name === f.name && g.type === f.type)), "with the template's fields");
    expect.ok(template.folders.every((name) => o.folders.some((f) => f.name === name)), 'its folders');
    const labels = await Promise.all(o.linkLabelIds.map((id) => done(expect, admin, R.LinkLabelGet, { id }, 'reading a label it made')));
    expect.ok(labels.some((l) => [l.fromKind, l.toKind].includes(o.kind) && [l.fromKind, l.toKind].includes('contact')), 'and its link to Contacts');
    await loggedBy(h, expect, o.id, ADMIN, 'creating from the template');
  },
  'custom-objects.template.ac2': async ({ h, expect }) => {
    const template = await propertiesTemplate(h, expect);
    const before = (await menu(h, expect)).length;
    for (const d of staff(h, 'Sam')) refused(expect, await call(d, X.ObjectCreate, { templateId: template.id }), 'forbidden', `Sam picks the template over ${d.surface}`);
    expect.equal((await menu(h, expect)).length, before, 'nothing is created');
  },
  'custom-objects.template.ac3': async ({ h, expect }) => {
    await noObjects(h, expect);
    await properties(h, expect, { plural: 'Properties' });
    const template = await propertiesTemplate(h, expect);
    const admin = rest(h, ADMIN);
    const preview = await done(expect, admin, X.ObjectCreate, { templateId: template.id, preview: true }, 'the preview');
    mentions(expect, preview.preview.clashes.join(' '), ['Properties'], 'the preview names the clash');
    const message = refused(expect, await call(admin, X.ObjectCreate, { templateId: template.id }), 'invalid_input', 'confirming with the clash', 'plural');
    mentions(expect, message, ['Properties'], 'the error names the clash');
    expect.equal((await menu(h, expect)).length, 1, 'nothing is created');
    const renamed = await done(expect, admin, X.ObjectCreate, { templateId: template.id, singular: 'Listing', plural: fresh('Listings') }, 'choosing another name');
    expect.ok(renamed.object !== null, 'with another name it is created');
  },
  'custom-objects.template.ac4': async ({ h, expect }) => {
    for (const d of staff(h, ADMIN)) {
      const list = await done(expect, d, X.TemplateList, {}, `listing the templates over ${d.surface}`);
      expect.ok(list.templates.length > 0, 'templates are offered');
      expect.ok(!list.templates.some((t) => t.category === 'healthcare' || /health|patient|medical|clinic/i.test(`${t.name} ${t.plural}`)), 'no healthcare template is listed');
    }
  },
  'custom-objects.template.ac5': async ({ h, expect }) => {
    const template = await propertiesTemplate(h, expect);
    const admin = rest(h, ADMIN);
    const made = await done(expect, admin, X.ObjectCreate, { templateId: template.id, plural: fresh('Properties') }, 'creating from the template');
    const o = made.object;
    if (!o) throw new Error('the object was not created');
    await undoLast(h, expect, admin, o.id, 'undoing');
    expect.ok(!(await menu(h, expect)).some((m) => m.id === o.id), 'it leaves the menu');
    const trashed = (await menu(h, expect, true)).find((m) => m.id === o.id);
    expect.ok(trashed !== undefined, "'Properties' moves to the trash");
    expect.equal(trashed?.fields.map((f) => f.name).sort(), o.fields.map((f) => f.name).sort(), 'with its fields');
  },
} satisfies Bindings;
