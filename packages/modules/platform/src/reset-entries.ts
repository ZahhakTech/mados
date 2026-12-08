// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { derivedId } from '@mados/record-core';
import type { Runtime, TenantContext, ToolContext } from '@mados/tools';
import type { Pool } from 'pg';

export const RESET_TOOL = 'auth.password-reset.complete';
export const SESSIONS_ENDED = 'user-sessions-ended';
const SETTLE_MS = 2 * 60_000;
const HOURLY_AFTER_MS = 60 * 60_000;

export const resetEntryId = (userId: string, version: number): string => derivedId('password-reset-entry', userId, String(version));

export function resetLine(userId: string, endedAt: Date): Parameters<ToolContext['activity']['change']>[0] {
  return { recordKind: SESSIONS_ENDED, recordId: userId, before: null, after: { sessionsEndedAt: endedAt.toISOString() }, versionBefore: null, versionAfter: 1 };
}

export function resetEvent(userId: string, brandId: string | null, host: string): Parameters<ToolContext['activity']['event']>[0] {
  return { type: 'auth.password-reset.completed', schemaVersion: 1, data: { userId, brandId, host } };
}

export interface ResetTenant {
  subAccountId: string | null;
  principal: TenantContext['principal'];
  brandId?: string;
}

export function resetEntries(options: { migrator: Pool; runtime?: () => Runtime; now: () => number; onError?: (error: unknown) => void }) {
  return {
    async sweep(): Promise<void> {
      let runtime: Runtime | undefined;
      try {
        runtime = options.runtime?.();
      } catch {
        return;
      }
      if (runtime === undefined) return;
      const now = options.now();
      const { rows } = await options.migrator.query<{ account_id: string; id: string; user_id: string; ended_at: Date; tenant: ResetTenant; brand_id: string | null; host: string }>(
        `SELECT account_id::text, id::text, user_id::text, ended_at, tenant, brand_id::text, host FROM public.platform_reset_entries
          WHERE ended_at <= $1 AND (retry_at IS NULL OR retry_at <= $2) ORDER BY ended_at LIMIT 100`,
        [new Date(now - SETTLE_MS), new Date(now)],
      );
      for (const row of rows) {
        try {
          const there = await options.migrator.query('SELECT 1 FROM activity_log WHERE account_id = $1 AND id = $2', [row.account_id, row.id]);
          if (there.rowCount === 0) {
            const { subAccountId, principal, brandId } = row.tenant;
            await runtime.logStanding({
              tenant: { accountId: row.account_id, subAccountId, principal, permissionVersion: 1, ...(brandId === undefined ? {} : { brandId }) },
              tool: RESET_TOOL,
              entryId: row.id,
              line: resetLine(row.user_id, row.ended_at),
              events: [resetEvent(row.user_id, row.brand_id, row.host)],
            });
          }
          await options.migrator.query('DELETE FROM public.platform_reset_entries WHERE account_id = $1 AND id = $2', [row.account_id, row.id]);
        } catch (error) {
          options.onError?.(error);
          if (now - row.ended_at.getTime() > HOURLY_AFTER_MS) {
            await options.migrator.query('UPDATE public.platform_reset_entries SET retry_at = $3 WHERE account_id = $1 AND id = $2', [row.account_id, row.id, new Date(now + HOURLY_AFTER_MS)]);
          }
        }
      }
    },
  };
}
