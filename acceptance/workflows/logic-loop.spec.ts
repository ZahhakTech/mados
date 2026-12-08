// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { buy, oneTime, product } from '../_support/payments.ts';
import {
  ADMIN, R, RUN_TOOLS, USER, W, ada, cast, chain, done, draft, enrolled, field, key, live, manual, rest, run, settle, stepLog, trigger, type Step,
} from '../_support/workflows.ts';
import { refusedPublish, viewOnlyAdds } from './helpers-logic.ts';

async function interests(h: Harness, expect: Expect) {
  const list = await done(expect, rest(h, ADMIN), R.CustomFieldList, { kind: 'contact' }, 'listing custom fields');
  return (
    list.fields.find((f) => f.key === 'interests') ??
    done(expect, rest(h, ADMIN), R.CustomFieldCreate, { kind: 'contact', name: 'Interests', type: 'multiple-choice', options: ['Yoga', 'Pilates'] }, "adding the list field 'Interests'")
  );
}

function loopOver(over: string, loopId = key('loop')): { steps: Step[]; loopId: string; afterId: string } {
  const body = key('fmt');
  const after = key('fmt');
  return {
    loopId,
    afterId: after,
    steps: [
      { id: loopId, kind: 'loop', over, body, next: after },
      { id: body, kind: 'formatter', op: 'text.upper', inputs: [`{{steps.${loopId}.item}}`], output: 'upper', next: null },
      { id: after, kind: 'formatter', op: 'text.upper', inputs: ['{{record.firstName}}'], output: 'done', next: null },
    ],
  };
}

const CHECKOUT = ['payments.accounts.connect', 'payments.accounts.list', 'payments.events.receive', 'payments.products.create', 'payments.checkouts.create', 'payments.checkouts.complete'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.logic.loop.ac1': [...RUN_TOOLS, ...CHECKOUT, 'contacts.create', 'records.timeline.list', 'records.notes.create'],
  'workflows.logic.loop.ac2': ['workflows.create', 'workflows.get'],
  'workflows.logic.loop.ac3': ['workflows.create', 'workflows.get', 'workflows.publish'],
  'workflows.logic.loop.ac4': [...RUN_TOOLS, 'contacts.create', 'custom-fields.list', 'custom-fields.create'],
  'workflows.logic.loop.ac5': [...RUN_TOOLS, 'contacts.create', 'custom-fields.list', 'custom-fields.create'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.logic.loop.ac1': async ({ h, expect }) => {
    const email = `ada.${key('o')}@example.com`.toLowerCase();
    const a = await ada(h, expect, { email });
    const loopId = key('loop');
    const noteId = key('note');
    const wf = await live(
      h,
      expect,
      'Order notes',
      chain([trigger(W.TRIGGERS.orderPlaced)], [
        { id: loopId, kind: 'loop', over: '{{trigger.items}}', body: noteId, next: null },
        { id: noteId, kind: 'note', body: `Bought {{steps.${loopId}.item.name}}`, next: null },
      ]),
    );
    const items = [];
    for (const name of ['Mug', 'Poster', 'Pen']) items.push({ priceId: oneTime(await product(h, expect, { name: `${name} ${key('p')}`, monthly: null })).id });
    await buy(h, expect, items, { email });
    const e = await settle(h, expect, (await enrolled(h, expect, wf.id, a.id, 'Ada enrolled by her order')).id, (x) => x.status !== 'active');
    expect.equal(e.status, 'finished', 'the loop runs through');
    const timeline = await done(expect, rest(h, USER), R.TimelineList, { recordId: a.id, types: ['note'] }, "reading Ada's notes");
    expect.equal(timeline.entries.filter((x) => x.summary.includes('Bought')).length, 3, 'Ada has 3 notes, one per item');
  },

  'workflows.logic.loop.ac2': async ({ h, expect }) => {
    await viewOnlyAdds(h, expect, 'Order notes', loopOver('{{record.fields.interests}}').steps[0] as Step);
  },

  'workflows.logic.loop.ac3': async ({ h, expect }) => {
    const { steps, loopId } = loopOver('{{record.city}}');
    const wf = await draft(h, expect, 'Order notes', manual(steps));
    await refusedPublish(h, expect, wf, loopId, 'a loop over City, which is not a list', ['city']);
  },

  'workflows.logic.loop.ac4': async ({ h, expect }) => {
    const list = await interests(h, expect);
    const c = await cast(h, expect, 'Cy');
    const { steps, loopId, afterId } = loopOver(`{{record.fields.${list.key}}}`);
    const wf = await live(h, expect, 'Interests loop', manual(steps));
    const e = await run(h, expect, wf.id, c.id);
    expect.equal(stepLog(expect, e, loopId, 'the loop').outcome, 'skipped', 'Cy skips the loop');
    expect.equal(stepLog(expect, e, afterId, 'the step after the loop').outcome, 'done', 'Cy goes on after it');
  },

  'workflows.logic.loop.ac5': async ({ h, expect }) => {
    const code = await field(h, expect, 'Internal code');
    const a = await ada(h, expect, { fields: { [code.key]: Array.from({ length: 1001 }, () => 'x').join(',') } });
    const split = key('fmt');
    const { steps, loopId } = loopOver(`{{steps.${split}.items}}`);
    const wf = await live(h, expect, 'Long loop', manual([{ id: split, kind: 'formatter', op: 'text.split', inputs: [`{{record.fields.${code.key}}}`], options: { separator: ',' }, output: 'items', next: loopId }, ...steps]));
    const e = await run(h, expect, wf.id, a.id);
    const entry = stepLog(expect, e, loopId, 'the loop');
    const reason = `${entry.reason ?? ''} ${e.endReason ?? ''}`;
    expect.ok(/1,?000/.test(reason), `the loop stops after 1,000 rounds and Ada's log gives the reason, got ${reason}`);
  },
} satisfies Bindings;
