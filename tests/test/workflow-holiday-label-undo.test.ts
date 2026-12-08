// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot } from '../src/index.ts';
import { entryOf, ok, OWNER, rest } from './attack-records.ts';
import { note } from './attack-workflows.ts';

it('restoring a closure label keeps the active pause and an independent workflow rename undoable', async () => {
  const h = await boot({ template: await acceptanceTemplate(), engine: true });
  try {
    const manager = rest(h, OWNER, 'Acme');
    const step = note('Arrange a welcome call');
    const workflow = ok<{ id: string }>(await manager.call('workflows.create', {
      name: 'Welcome calls',
      type: 'informational:account',
      from: { format: 1, triggers: [{ id: 'welcome', kind: 'tag.added', options: { tag: 'new-client' }, filter: null, start: step.id }], steps: [step], settings: {} },
    }), 'create the agency workflow');
    const id = workflow.id;
    ok(await manager.call('workflows.publish', { id }), 'publish the workflow');
    const from = h.clock.now() + 86_400_000;
    const to = from + 7_200_000;
    const period = { from: new Date(from).toISOString(), to: new Date(to).toISOString(), workflowIds: [id] };
    const update = 'workflows.scheduled-pauses.update';
    const original = ok<{ pauses: { id: string }[] }>(await manager.call(update, { pauses: [{ ...period, name: 'Office closed' }] }), 'save the closure');
    const pause = original.pauses[0];
    if (!pause) throw new Error('Expected one saved closure');
    ok(await manager.call(update, { pauses: [{ ...period, id: pause.id, name: 'Training morning' }] }), 'give the closure a new label');
    const labelEntry = await entryOf(h, update, pause.id);
    await h.clock.advance(from + 60_000 - h.clock.now());
    const read = async () => ok<{ status: string; name: string }>(await manager.call('workflows.get', { id }), 'read back the workflow');
    await expect.poll(async () => { await h.engine?.settle(); return (await read()).status; }).toBe('paused');
    ok(await manager.call('workflows.update', { id, name: 'Client welcome calls' }), 'rename the paused workflow');
    const workflowEntry = await entryOf(h, 'workflows.update', id);
    expect(await read()).toMatchObject({ name: 'Client welcome calls', status: 'paused' });
    ok(await manager.call('activity-log.undo', { entryId: labelEntry }), 'restore the previous closure label');
    await h.engine?.settle();
    expect(await read()).toMatchObject({ name: 'Client welcome calls', status: 'paused' });
    const { pauses } = ok<{ pauses: { id: string; name: string; pausedWorkflowIds: string[] }[] }>(await manager.call('workflows.scheduled-pauses.list', {}), 'read the active closure');
    expect(pauses).toContainEqual(expect.objectContaining({ id: pause.id, name: 'Office closed', pausedWorkflowIds: [id] }));
    const undo = ok<{ conflicts: unknown[] }>(await manager.call('activity-log.undo', { entryId: workflowEntry }), 'restore the workflow name');
    expect(undo.conflicts).toEqual([]);
    expect(await read()).toMatchObject({ name: 'Welcome calls', status: 'paused' });
    await h.clock.advance(to + 60_000 - h.clock.now());
    await expect.poll(async () => { await h.engine?.settle(); return (await read()).status; }).toBe('published');
  } finally { await h.close(); }
}, 180_000);
