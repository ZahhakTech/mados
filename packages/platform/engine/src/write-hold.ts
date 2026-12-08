// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Pool } from 'pg';

export const WRITE_HOLDS_READ_MS = 3_000;

export function writeHoldsSource(migrator: Pick<Pool, 'query'>, options: { readMs?: number } = {}): { held(): Promise<boolean> } {
  const readMs = options.readMs ?? WRITE_HOLDS_READ_MS;
  const now = () => performance.now();
  let known: { held: boolean; at: number } | null = null;
  let reading: Promise<boolean> | null = null;
  return {
    async held() {
      if (known !== null && now() - known.at < readMs) return known.held;
      reading ??= migrator
        .query<{ held: boolean }>('SELECT engine.writes_held() AS held')
        .then(({ rows }) => {
          known = { held: rows[0]?.held === true, at: now() };
          return known.held;
        })
        .finally(() => {
          reading = null;
        });
      return reading;
    },
  };
}
