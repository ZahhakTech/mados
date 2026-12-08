// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { expect, it } from 'vitest';
import { boot } from '../src/index.ts';
import { entryOf, ok, OWNER, rest } from './attack-account.ts';

it('preserves an unprocessed daily task through a staff edit and Undo, and stops scheduling when paused', async () => {
  const due = Math.floor(Date.now() / 60_000) * 60_000 - 3_600_000;
  const h = await boot({ now: () => due - 60_000 });
  try {
    const staff = rest(h, OWNER, 'Acme');
    const dueAt = new Date(due).toISOString();
    const { id, nextAt } = ok<{ id: string; nextAt: string }>(await staff.call('tasks.recurrences.create', {
      title: 'Review site visits',
      recurrence: { rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: dueAt.slice(0, 10), startsAt: dueAt.slice(11, 16) },
    }), 'schedule a daily task');
    expect(nextAt).toBe(dueAt);
    const readTimers = async () => {
      const result = await h.pools.migrator.query<{ run_at: Date; at: string }>("SELECT run_at, data->>'at' AS at FROM engine.scheduled_event WHERE key = $1", ['task-series:' + id]);
      return result.rows.map(row => ({ dispatchAt: row.run_at.toISOString(), occurrenceAt: row.at }));
    };
    const pending = await readTimers();
    expect(pending.map(timer => timer.occurrenceAt)).toEqual([dueAt]);
    await h.clock.advance(90_000);
    const edit = await staff.call('tasks.recurrences.update', { id, description: 'Bring the site photos' });
    const history = entryOf(edit, 'edit instructions after the scheduled time');
    expect(ok<{ nextAt: string }>(edit, 'read the date returned to staff').nextAt).toBe(dueAt);
    ok(await staff.call('activity-log.undo', { entryId: history }), 'restore previous instructions');
    const restored = await h.pools.migrator.query<{ description: string; next_at: Date }>('SELECT description, next_at FROM task_series WHERE id = $1', [id]);
    expect(restored.rows[0]?.description).toBe('');
    expect(restored.rows[0]?.next_at.toISOString()).toBe(dueAt);
    expect(await readTimers()).toEqual(pending);
    const paused = ok<{ active: boolean; nextAt: string | null }>(await staff.call('tasks.recurrences.update', { id, active: false }), 'pause the daily series');
    expect(paused).toMatchObject({ active: false, nextAt: null });
    expect(await readTimers()).toEqual([]);
  } finally { await h.close(); }
}, 120_000);
