// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { attention } from '../_support/channels.ts';
import { ADMIN, R, USER, W, ada, bob, chain, done, enrollmentsOf, key, live, passTo, rest, trigger, addTag } from '../_support/workflows.ts';
import { HOUR, PARIS, nextLocal } from './helpers-clock.ts';
import { LISTEN_TOOLS, refusedTrigger, viewOnlyAddsTrigger } from './helpers-triggers.ts';

const T = W.TRIGGERS;

async function inactive(h: Harness, expect: Expect, tag = 'inactive'): Promise<string> {
  const list = await done(expect, rest(h, USER), R.SmartListSave, { name: `Inactive 30 days ${key('l')}`, kind: 'contact', filter: { field: 'tags', op: 'is', value: tag } }, "saving 'Inactive 30 days'");
  return list.id;
}

async function winBack(h: Harness, expect: Expect, after = 0) {
  const tag = `inactive ${key('t')}`;
  const [a, b] = [await ada(h, expect, { tags: [tag] }), await bob(h, expect, { tags: [tag] })];
  const smartListId = await inactive(h, expect, tag);
  const wf = await live(h, expect, 'Win back', chain([trigger(T.schedule, { every: 'weekly', days: ['mon'], at: '09:00', smartListId })], [addTag(`won ${key('m')}`)], { timeZone: PARIS }));
  return { a, b, smartListId, wf, monday: nextLocal(h, 'mon', '09:00', PARIS, after) };
}

async function counts(h: Harness, expect: Expect, workflowId: string, ids: readonly string[]): Promise<number[]> {
  const out: number[] = [];
  for (const id of ids) out.push((await enrollmentsOf(h, expect, workflowId, id)).length);
  return out;
}

const TOOLS = [...LISTEN_TOOLS, 'workflows.update', 'workflows.enrol', 'records.smart-lists.save', 'contacts.create', 'contacts.get'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.trigger.schedule.ac2': ['workflows.create', 'workflows.get', 'records.smart-lists.save'],
  'workflows.trigger.schedule.ac3': ['workflows.create', 'workflows.get', 'records.smart-lists.save'],
  'workflows.trigger.schedule.ac1': TOOLS,
  'workflows.trigger.schedule.ac4': [...TOOLS, 'records.smart-lists.delete', 'needs-attention.list'],
  'workflows.trigger.schedule.ac5': TOOLS,
  'workflows.trigger.schedule.ac6': TOOLS,
};

export default {
  'workflows.trigger.schedule.ac2': async ({ h, expect }) => {
    const smartListId = await inactive(h, expect);
    await viewOnlyAddsTrigger(h, expect, 'Win back', trigger(T.schedule, { every: 'weekly', days: ['mon'], at: '09:00', smartListId }));
  },

  'workflows.trigger.schedule.ac3': async ({ h, expect }) => {
    const smartListId = await inactive(h, expect);
    const text = await refusedTrigger(h, expect, 'Win back', trigger(T.schedule, { every: 'weekly', days: [], at: '09:00', smartListId }), 'definition.triggers.0.options');
    expect.ok(/day/i.test(text), `the error says a weekly schedule needs at least one day, got ${text}`);
  },
  'workflows.trigger.schedule.ac1': async ({ h, expect }) => {
    const { a, b, wf, monday } = await winBack(h, expect);
    await passTo(h, monday - 60_000);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [0, 0], 'nobody is enrolled at 8:59');
    await passTo(h, monday + 1_000);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [1, 1], 'Ada and Bob are enrolled at 9:00');
    await passTo(h, monday + 2 * HOUR);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [1, 1], 'once each');
  },

  'workflows.trigger.schedule.ac4': async ({ h, expect }) => {
    const { a, b, smartListId, wf, monday } = await winBack(h, expect);
    await done(expect, rest(h, USER), R.SmartListDelete, { id: smartListId }, "deleting 'Inactive 30 days'");
    await passTo(h, monday + 1_000);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [0, 0], 'nobody is enrolled');
    await attention(h, expect, ['Win back', 'smart list'], 'the schedule with its list deleted', ADMIN);
  },

  'workflows.trigger.schedule.ac5': async ({ h, expect }) => {
    const { a, b, wf, monday } = await winBack(h, expect);
    await passTo(h, monday - 5 * 60_000);
    await h.engine?.deploy();
    await passTo(h, monday + 30 * 60_000);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [1, 1], 'the 9:00 start happens once it recovers at 9:30');
    await passTo(h, monday + 2 * HOUR);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [1, 1], 'once');
  },

  'workflows.trigger.schedule.ac6': async ({ h, expect }) => {
    const year = new Date(nextLocal(h, null, '12:00', PARIS)).getUTCFullYear() + (new Date(nextLocal(h, null, '12:00', PARIS)).getUTCMonth() >= 2 ? 1 : 0);
    const lastSunday = new Date(Date.UTC(year, 2, 31));
    lastSunday.setUTCDate(31 - lastSunday.getUTCDay());
    await passTo(h, lastSunday.getTime() - 36 * HOUR);
    const { a, b, wf, monday } = await winBack(h, expect);
    expect.ok(monday > lastSunday.getTime(), 'the Monday comes after the clocks change');
    await passTo(h, monday - 60_000);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [0, 0], 'nobody is enrolled at 8:59 local time');
    await passTo(h, monday + 1_000);
    expect.equal(await counts(h, expect, wf.id, [a.id, b.id]), [1, 1], 'the start happens at 9:00 local time');
  },
} satisfies Bindings;
