// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { setTimeout as delay } from 'node:timers/promises';

export async function waitBetweenPasses(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  try {
    await delay(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

export async function drainWithin(work: Promise<unknown>, graceMs: number): Promise<void> {
  const deadline = new AbortController();
  try {
    await Promise.race([work, delay(graceMs, undefined, { signal: deadline.signal })]);
  } finally {
    deadline.abort();
  }
}
