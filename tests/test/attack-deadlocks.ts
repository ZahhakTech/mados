// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../src/index.ts';

export const DEADLOCK_REPORT_LAG_MS = 11_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function deadlocksReported(h: Harness): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT deadlocks::text AS n FROM pg_stat_database WHERE datname = current_database()');
  return Number(rows[0]?.n ?? 0);
}

const opened = new WeakSet<Harness>();

export async function deadlocksAtStart(h: Harness): Promise<number> {
  if (opened.has(h)) return deadlocksReported(h);
  opened.add(h);
  return settledDeadlocks(h);
}

export async function settledDeadlocks(h: Harness): Promise<number> {
  let last = await deadlocksReported(h);
  for (let tries = 0; tries < 6; tries++) {
    await sleep(DEADLOCK_REPORT_LAG_MS);
    const now = await deadlocksReported(h);
    if (now === last) return now;
    last = now;
  }
  return last;
}
