// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { moveSendContacts } from '@mados/engine';
import { dbOf, rows, type Place, type RecordMerge, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import { EMAIL, loadRow, logChange, type Row } from './objects.ts';

export async function followEmailMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = dbOf(context);
  const before = await rows<Row>(db, 'SELECT * FROM email_messages WHERE sub_account_id = $1 AND account_id = $2 AND contact_id = $3 ORDER BY id FOR UPDATE', [
    place.subAccountId,
    place.accountId,
    merge.mergedId,
  ]);
  if (before.length === 0) return;
  const moved = await rows<Row>(
    db,
    'UPDATE email_messages SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = ANY ($3::uuid[]) RETURNING *',
    [place.subAccountId, place.accountId, before.map((row) => row.id), merge.keptId],
  );
  const after = new Map(moved.map((row) => [row.id, row]));
  for (const row of before) {
    const now = after.get(row.id);
    if (now) logChange(context, EMAIL, row, now);
  }
  await moveSendContacts(db, 'email', moved.map((row) => row.id), merge.keptId);
}

export const emailUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const row = await loadRow(db, place, EMAIL, id, { lock: true });
    return row ? Number(row.version) : null;
  },
  async restore(db, place, id, state) {
    const contactId = state !== null && typeof state === 'object' ? (state as { contact_id?: unknown }).contact_id : undefined;
    if (typeof contactId !== 'string') throw new Error(`an email line names no Contact to put back (${id})`);
    const row = await rows<{ version: string }>(db, 'UPDATE email_messages SET contact_id = $4, version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING version', [
      place.subAccountId,
      place.accountId,
      id,
      contactId,
    ]);
    await moveSendContacts(db, 'email', [id], contactId);
    return { version: Number(row[0]?.version ?? 0) };
  },
  describe: () => Promise.resolve(''),
};
