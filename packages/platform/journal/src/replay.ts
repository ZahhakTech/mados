// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import type { JournalStore } from './store.ts';
import type { JournalEntry } from './writer.ts';

export interface ReplayResult {
  applied: number;
  skipped: number;
  unapplied: Record<string, number>;
  position: number;
}

export async function replayRecoveryJournal(options: { migrator: Pool; store: JournalStore; fallback?: JournalStore; cell: string }): Promise<ReplayResult> {
  const prefix = `journal/${options.cell}/`;
  const names = new Map<string, JournalStore>();
  for (const name of await options.store.list(prefix)) names.set(name, options.store);
  if (options.fallback) for (const name of await options.fallback.list(prefix)) if (!names.has(name)) names.set(name, options.fallback);
  const result: ReplayResult = { applied: 0, skipped: 0, unapplied: {}, position: 0 };
  for (const name of [...names.keys()].sort()) {
    const from = names.get(name);
    const body = from ? await from.get(name) : null;
    if (body === null) continue;
    const entry = JSON.parse(body) as JournalEntry;
    const storedIn = from === options.store ? 'recovery' : 'third';
    const { rows } = await options.migrator.query<{ outcome: 'applied' | 'skipped' | 'unapplied' }>('SELECT recovery.replay_entry($1::jsonb) AS outcome', [JSON.stringify({ ...entry, storedIn })]);
    const outcome = rows[0]?.outcome;
    if (outcome === 'applied') result.applied += 1;
    else if (outcome === 'unapplied') result.unapplied[entry.eventType] = (result.unapplied[entry.eventType] ?? 0) + 1;
    else result.skipped += 1;
    result.position = Math.max(result.position, entry.seq);
  }
  return result;
}
