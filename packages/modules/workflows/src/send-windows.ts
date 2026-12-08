// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { ClientBase } from 'pg';
import type * as z from 'zod';
import type { SendWindow } from './schemas.ts';
import type { Scope } from './store.ts';

export interface WindowRow {
  id: string;
  sub_account_id: string | null;
  purpose: string;
  opens: string | null;
  closes: string | null;
  cap_per_day: number | null;
  locked: boolean;
  version: string | number;
  deleted_at: Date | null;
}

export async function windowsOf(db: ClientBase, scope: Scope): Promise<z.output<typeof SendWindow>[]> {
  const { rows } = await db.query<WindowRow>(
    'SELECT id, sub_account_id, purpose, opens, closes, cap_per_day, locked, version, deleted_at FROM workflow_send_windows WHERE account_id = $1 AND (sub_account_id IS NULL OR sub_account_id IS NOT DISTINCT FROM $2) AND deleted_at IS NULL',
    [scope.accountId, scope.subAccountId],
  );
  const purposes = [...new Set(['marketing', ...rows.map((r) => r.purpose)])].sort();
  return purposes.map((purpose) => {
    const account = rows.find((r) => r.sub_account_id === null && r.purpose === purpose);
    const own = scope.subAccountId === null ? undefined : rows.find((r) => r.sub_account_id === scope.subAccountId && r.purpose === purpose);
    const use = account?.locked ? account : (own ?? account);
    return {
      purpose,
      window: use?.opens && use.closes ? { opens: use.opens, closes: use.closes } : null,
      capPerDay: use?.cap_per_day ?? null,
      lockedByAccount: account?.locked === true,
    };
  });
}
