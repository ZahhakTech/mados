// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ToolError } from '@mados/tools';
import type { Pool } from 'pg';

export const CHARGING_HELD_RETRY_SECONDS = 60;

export function chargeHoldGate(migrator: Pick<Pool, 'query'>): () => Promise<void> {
  return async () => {
    const { rows } = await migrator.query<{ held: boolean }>('SELECT engine.charging_held() AS held');
    if (rows[0]?.held !== true) return;
    throw new ToolError({
      code: 'operation_in_progress',
      message:
        'Payments are paused for a while. Nothing was charged, refunded or paid out: try again later with the same operation_id, and it goes through once.',
      retryAfterSeconds: CHARGING_HELD_RETRY_SECONDS,
    });
  };
}
