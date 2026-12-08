// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { PasswordService } from '@mados/identity';
import type { Pool } from 'pg';

export interface SessionEndsWorker {
  settle(): Promise<void>;
  stop(): void;
}

const BATCH = 50;

export function startSessionEnds(options: { migrator: Pool; passwords: Pick<PasswordService, 'endSessions' | 'setActive' | 'setName'>; pollMs?: number; onError?: (error: unknown) => void; afterPass?: () => Promise<void> }): SessionEndsWorker {
  const { migrator, passwords } = options;
  const pollMs = options.pollMs ?? 5_000;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<void> | null = null;

  async function pass(): Promise<void> {
    const { rows } = await migrator.query<{ account_id: string; user_id: string; email: string; host: string | null }>('SELECT account_id, user_id, email, host FROM recovery.session_ends_waiting($1)', [BATCH]);
    for (const row of rows) {
      if (stopped) return;
      try {
        if (row.host !== null) {
          await passwords.endSessions?.(row.host, row.email);
          const removed = await migrator.query<{ removed: boolean }>('SELECT deactivated_at IS NOT NULL AS removed FROM public.users WHERE account_id = $1 AND id = $2', [row.account_id, row.user_id]);
          if (removed.rows[0]?.removed === true) await passwords.setActive?.(row.host, row.email, false);
        }
        await migrator.query('SELECT recovery.session_ended($1, $2)', [row.account_id, row.user_id]);
      } catch (error) {
        await migrator.query('SELECT recovery.session_end_failed($1, $2, $3)', [row.account_id, row.user_id, error instanceof Error ? error.message : String(error)]);
        options.onError?.(error);
      }
    }
    if (!stopped) await syncNames();
    if (!stopped) await options.afterPass?.();
  }

  async function syncNames(): Promise<void> {
    if (passwords.setName === undefined) return;
    const { rows } = await migrator.query<{ account_id: string; user_id: string; asks: string; email: string; first_name: string; last_name: string; name: string; host: string | null }>(
      'SELECT account_id, user_id, asks, email, first_name, last_name, name, host FROM public.platform_sign_in_names_waiting($1)',
      [BATCH],
    );
    for (const row of rows) {
      if (stopped) return;
      if (row.host === null) {
        await migrator.query('SELECT public.platform_sign_in_name_failed($1, $2, $3, $4)', [row.account_id, row.user_id, row.asks, 'the Account has no live app host yet']);
        continue;
      }
      try {
        await passwords.setName(row.host, row.email, { firstName: row.first_name, lastName: row.last_name, displayName: row.name });
        await migrator.query('SELECT public.platform_sign_in_name_synced($1, $2, $3)', [row.account_id, row.user_id, row.asks]);
      } catch (error) {
        await migrator.query('SELECT public.platform_sign_in_name_failed($1, $2, $3, $4)', [row.account_id, row.user_id, row.asks, error instanceof Error ? error.message : String(error)]);
        options.onError?.(error);
      }
    }
  }

  async function tick(): Promise<void> {
    if (stopped) return;
    try {
      await pass();
    } catch (error) {
      options.onError?.(error);
    }
    if (!stopped) timer = setTimeout(() => void run(), pollMs);
  }

  function run(): Promise<void> {
    if (timer) clearTimeout(timer);
    timer = null;
    running ??= tick().finally(() => {
      running = null;
    });
    return running;
  }

  timer = setTimeout(() => void run(), pollMs);
  return {
    async settle() {
      if (stopped) return;
      if (running) await running;
      await run();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
