// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { workspaceRoot } from '@mados/db';
import { describe, expect, it } from 'vitest';

const SOONEST_MINUTES = 15;

const BEFORE_THE_RULE: Readonly<Record<string, string>> = {
  'packages/modules/ai/migrations/0023_open_turns_get_their_close.sql': 'planned its closes due at once, which is the fault the rule answers; 0024 plans them again 15 minutes on, and 0023 plans nothing where a close is already planned',
  'packages/modules/payments/migrations/0022_subscription_renewals.sql': "written before the rule: it plans each subscription's renewal at its period's end, a time that may be past; it ran before any install had subscriptions",
  'packages/modules/payments/migrations/0027_invoice_schedules_issue.sql': "written before the rule: it plans each invoice schedule at its own start, a time that may be past; it ran before any install had invoice schedules",
  'packages/modules/reporting/migrations/0005_schedule_runs.sql': "written before the rule: it plans each report schedule at its own next run, a time that may be past; it ran before any install had report schedules",
};

interface Planned {
  file: string;
  statement: string;
}

function planned(): Planned[] {
  const root = workspaceRoot();
  const out: Planned[] = [];
  for (const base of ['packages/modules', 'packages/platform']) {
    for (const name of readdirSync(path.join(root, base))) {
      const dir = path.join(base, name, 'migrations');
      if (!existsSync(path.join(root, dir))) continue;
      for (const file of readdirSync(path.join(root, dir)).filter((f) => f.endsWith('.sql')).sort()) {
        const sql = readFileSync(path.join(root, dir, file), 'utf8');
        const top = sql.replace(/\$[a-zA-Z_]*\$[\s\S]*?\$[a-zA-Z_]*\$/g, ' BODY ').replace(/--[^\n]*/g, '');
        for (const part of top.split(';')) {
          const statement = part.trim().replace(/\s+/g, ' ');
          if (!/^(insert|select|with|do|update)\b/i.test(statement)) continue;
          const plans = /insert\s+into\s+engine\.scheduled_event\b/i.test(statement) || /engine\.schedule_event\s*\(/i.test(statement) || /update\s+engine\.scheduled_event\b[\s\S]*\brun_at\s*=/i.test(statement);
          if (plans) out.push({ file: path.join(dir, file), statement });
        }
      }
    }
  }
  return out;
}

function minutesOf(amount: string, unit: string): number | null {
  const n = Number(amount);
  if (!Number.isFinite(n)) return null;
  if (/^minutes?$/i.test(unit)) return n;
  if (/^hours?$/i.test(unit)) return n * 60;
  if (/^days?$/i.test(unit)) return n * 24 * 60;
  return null;
}

function followsTheRule(statement: string): boolean {
  const later = [...statement.matchAll(/now\(\)\s*\+\s*interval\s*'(\d+(?:\.\d+)?)\s+([a-z]+)'/gi)].map((m) => minutesOf(m[1] ?? '', m[2] ?? ''));
  if (later.length === 0 || later.some((minutes) => minutes === null || minutes < SOONEST_MINUTES)) return false;
  const bare = statement.replace(/now\(\)\s*\+\s*interval\s*'[^']*'/gi, 'LATER');
  return !/\bnow\(\)/i.test(bare) || /greatest\s*\([^)]*LATER[^)]*\)/i.test(bare);
}

describe('due events a migration plans', () => {
  it('are due no sooner than 15 minutes on by the database clock, in every migration that plans one outside a function, but the ones listed as written before the rule', () => {
    const all = planned();
    expect(all.map((p) => p.file), 'the reader finds the two AI migrations that plan closes').toEqual(expect.arrayContaining(['packages/modules/ai/migrations/0023_open_turns_get_their_close.sql', 'packages/modules/ai/migrations/0024_open_turns_get_their_close_again.sql']));
    const breaking = all.filter((p) => !(p.file in BEFORE_THE_RULE) && !followsTheRule(p.statement)).map((p) => `${p.file}: ${p.statement.slice(0, 200)}`);
    expect(breaking, 'migrations that plan an event due sooner than 15 minutes on').toEqual([]);
    expect(followsTheRule(all.find((p) => p.file.endsWith('0024_open_turns_get_their_close_again.sql'))?.statement ?? ''), 'migration 0024 is held by the rule, not by the list').toBe(true);
  });

  it('a migration listed as written before the rule still exists and still plans its event the old way', () => {
    const all = planned();
    const stale = Object.keys(BEFORE_THE_RULE).filter((file) => !all.some((p) => p.file === file && !followsTheRule(p.statement)));
    expect(stale, 'listed migrations that no longer need listing').toEqual([]);
  });

  it('the reader tells the forms apart: the clock alone and a short wait break the rule; 15 minutes, an hour and the later of a time and 15 minutes keep it', () => {
    const insert = (when: string) => `INSERT INTO engine.scheduled_event (key, run_at, tool) SELECT 'k', ${when}, 't' FROM things`;
    expect([insert('now()'), insert("now() + interval '5 minutes'"), insert('t.due_at'), insert("now() + interval '15 seconds'")].map(followsTheRule)).toEqual([false, false, false, false]);
    expect([insert("now() + interval '15 minutes'"), insert("now() + interval '1 hour'"), insert("greatest(t.due_at, now() + interval '15 minutes')")].map(followsTheRule)).toEqual([true, true, true]);
  });
});
