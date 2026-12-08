// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { entryOf, ok, OWNER, rest } from './attack-account.ts';

it('keeps the pending scheduled run when staff undo a separate Contact tag trigger', async () => {
  const due = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
  const h = await boot({ now: () => due - 60_000 });
  try {
    const business = rest(h, OWNER, 'Acme');
    const dueAt = new Date(due).toISOString();
    const { id, nextRunAt } = ok<{ id: string; nextRunAt: string }>(await business.call('routines.create', {
      name: 'Morning lead report', task: 'List my new Contacts.',
      schedule: { rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: dueAt.slice(0, 10), startsAt: dueAt.slice(11, 16) },
      grant: { tools: ['contacts.list'] },
    }), 'save the daily report');
    expect(nextRunAt).toBe(dueAt);
    const change = await business.call('routines.triggers.set', { id, triggers: [{ kind: 'tag-added', tag: 'ready-for-follow-up' }] });
    const separateEdit = entryOf(change, 'save the extra Contact trigger');
    await h.clock.advance(90_000);
    const read = async () => ok<{ nextRunAt: string; runs: unknown[]; triggers: { kind: string; tag?: string }[] }>(await business.call('routines.get', { id }), 'read the pending job');
    expect(await read()).toMatchObject({ nextRunAt: dueAt, triggers: [{ kind: 'tag-added', tag: 'ready-for-follow-up' }], runs: [] });
    ok(await business.call('activity-log.undo', { entryId: separateEdit }), 'undo only the tag trigger');
    expect(await read()).toMatchObject({ nextRunAt: dueAt, triggers: [], runs: [] });
  } finally { await h.close(); }
}, 120_000);
