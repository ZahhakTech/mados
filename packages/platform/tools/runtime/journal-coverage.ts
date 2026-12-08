// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';
import type { Registry } from '../src/registry.ts';

export interface JournalGaps {
  tools: string[];
  unapplied: string[];
}

export async function journalGaps(migrator: Pool, registry?: Registry): Promise<JournalGaps> {
  const { rows } = await migrator.query<{ event_type: string; applies: boolean }>('SELECT event_type, (applier IS NOT NULL) AS applies FROM recovery.journal_types ORDER BY event_type');
  const kept = new Map(rows.map((row) => [row.event_type, row.applies]));
  const tools: string[] = [];
  for (const tool of registry?.tools ?? []) {
    const ends = tool.endsAccess;
    if (ends === undefined || !('journaled' in ends)) continue;
    const applies = kept.get(ends.journaled);
    if (applies === undefined) tools.push(`${tool.name} ends access with ${ends.journaled}, which recovery.journal_types does not list, so a restore brings that access back.`);
    else if (!applies) tools.push(`${tool.name} ends access with ${ends.journaled}, which the journal keeps with no applier, so a restore brings that access back.`);
  }
  return { tools, unapplied: rows.filter((row) => !row.applies).map((row) => row.event_type) };
}
