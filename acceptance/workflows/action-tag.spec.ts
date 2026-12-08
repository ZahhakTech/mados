// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN, W, ada, addTag, call, chain, draft, enrolled, get, getContact, lastEntry, live, manual, refused, rest, run, trigger,
} from '../_support/workflows.ts';
import { CORE, REFUSED, UNDO, addRefused, byWorkflow, noneByWorkflow, undo } from './helpers-actions-a.ts';

const tagNames = (c: { tags: { name: string }[] }) => c.tags.map((t) => t.name.toLowerCase());

export const uses: BindingFile['uses'] = {
  'workflows.action.tag.ac1': CORE,
  'workflows.action.tag.ac2': REFUSED,
  'workflows.action.tag.ac3': REFUSED,
  'workflows.action.tag.ac4': CORE,
  'workflows.action.tag.ac5': CORE,
  'workflows.action.tag.ac6': [...CORE, ...UNDO],
};

export default {
  'workflows.action.tag.ac1': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const w = await live(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    await run(h, expect, w.id, a.id);
    expect.ok(tagNames(await getContact(expect, rest(h, 'Sam'), a.id)).includes('nurtured'), "Ada has 'nurtured'");
    await byWorkflow(h, expect, a.id, w.id, 'Sam', 'the tag step');
  },

  'workflows.action.tag.ac2': async ({ h, expect }) => {
    await addRefused(h, expect, 'Welcome series', addTag('nurtured'));
  },

  'workflows.action.tag.ac3': async ({ h, expect }) => {
    const w = await draft(h, expect, 'Welcome series', manual([]));
    const text = refused(expect, await call(rest(h, 'Sam'), W.WorkflowUpdate, { id: w.id, definition: manual([addTag('   ')]) }), 'invalid_input', 'a tag step whose tag is only spaces', 'definition.steps.0');
    expect.ok(/name/i.test(text), `the error says a tag needs a name: ${text}`);
    expect.equal((await get(h, expect, w.id)).revision, w.revision, 'nothing changes');
  },

  'workflows.action.tag.ac4': async ({ h, expect }) => {
    const a = await ada(h, expect, { tags: ['vip'] });
    const w = await live(h, expect, 'Welcome series', manual([addTag('VIP')]));
    await run(h, expect, w.id, a.id);
    expect.equal(tagNames(await getContact(expect, rest(h, 'Sam'), a.id)).filter((t) => t === 'vip').length, 1, "Ada keeps one 'vip' tag");
    await noneByWorkflow(h, expect, a.id, w.id, 'adding a tag Ada already has');
  },

  'workflows.action.tag.ac5': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const hot = await live(h, expect, 'Hot prospects', chain([trigger(W.TRIGGERS.tagAdded, { tag: 'hot' })], [addTag('hot-followed')]));
    const w = await live(h, expect, 'Welcome series', manual([addTag('hot')]));
    await run(h, expect, w.id, a.id);
    await enrolled(h, expect, hot.id, a.id, "the tag 'hot' to start 'Hot prospects'");
  },

  'workflows.action.tag.ac6': async ({ h, expect }) => {
    const a = await ada(h, expect);
    const w = await live(h, expect, 'Welcome series', manual([addTag('nurtured')]));
    await run(h, expect, w.id, a.id);
    const entry = await byWorkflow(h, expect, a.id, w.id, null, 'the tag step');
    const undone = await undo(h, entry.id, ADMIN);
    expect.done(undone, 'the Admin undoes the entry');
    expect.ok(!tagNames(await getContact(expect, rest(h, ADMIN), a.id)).includes('nurtured'), "Ada no longer has 'nurtured'");
    expect.equal((await lastEntry(h, a.id)).undoOf, entry.id, 'the undo is logged as its own entry');
  },
} satisfies Bindings;
