// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { one, type RecordUndoTarget } from '@mados/record-core';

export const draftUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, recordId) {
    const row = await one<{ deleted: boolean }>(db, 'SELECT deleted_at IS NOT NULL AS deleted FROM prospect_drafts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, recordId]);
    return row ? (row.deleted ? 2 : 1) : null;
  },
  async restore(db, place, recordId, state) {
    const deleted = state === null || (typeof state === 'object' && (state as { deletedAt?: unknown }).deletedAt !== null);
    await db.query('UPDATE prospect_drafts SET deleted_at = CASE WHEN $4 THEN coalesce(deleted_at, now()) ELSE NULL END WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, recordId, deleted]);
    return { version: deleted ? 2 : 1 };
  },
};
