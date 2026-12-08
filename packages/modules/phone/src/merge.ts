// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { dbOf, findRecords, invalid, type Place, type RecordMerge, type RecordUndoTarget } from '@mados/record-core';
import type { ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import { CALL, callFacts, type CallData, type CallObj } from './calls.ts';
import { load, lockContactCalls } from './store.ts';

export const CALL_CONTACT = 'phone-call-contact';

async function moveCalls(db: ClientBase, place: Place, calls: CallObj[], contactId: string, context?: ToolContext): Promise<void> {
  if (calls.length === 0) return;
  await db.query(
    `UPDATE phone.objects SET data = jsonb_set(data, '{contactId}', to_jsonb($4::text)), version = version + 1
     WHERE account_id = $1 AND sub_account_id = $2 AND kind = 'call' AND id = ANY ($3::uuid[])`,
    [place.accountId, place.subAccountId, calls.map((call) => call.id), contactId],
  );
  if (context) {
    for (const call of calls) {
      if (call.deletedAt === null) await callFacts(context, db, call, { ...call, version: call.version + 1, data: { ...call.data, contactId } });
    }
  }
}

export async function followCallMerge(context: ToolContext, place: Place, merge: RecordMerge): Promise<void> {
  if (merge.kind !== 'contact') return;
  const db = dbOf(context);
  const calls = await lockContactCalls<CallData>(db, place, { contactId: merge.mergedId });
  await moveCalls(db, place, calls, merge.keptId, context);
  for (const call of calls) {
    context.activity.change({
      recordKind: CALL_CONTACT, recordId: call.id, subAccountId: place.subAccountId,
      before: { contactId: merge.mergedId }, after: { contactId: merge.keptId }, versionBefore: call.version, versionAfter: call.version + 1,
    });
  }
}

export const callContactUndo: RecordUndoTarget = {
  after: ['contact'],
  judgesItself: true,
  async lockVersion(db, place, id) {
    return (await lockContactCalls<CallData>(db, place, { callId: id }))[0]?.version ?? null;
  },
  async restore(db, place, id, state, was, context) {
    const call = await load<CallData>(db, place, CALL, id, { trash: true });
    if (!call) throw new Error('The locked call disappeared while undoing its Contact merge.');
    const contactId = (state as { contactId?: unknown } | null)?.contactId;
    const from = (was as { contactId?: unknown } | null)?.contactId;
    const before = { contactId: call.data.contactId };
    if (typeof contactId !== 'string' || call.data.contactId !== from) {
      return { version: call.version, put: { before, after: before } };
    }
    await moveCalls(db, place, [call], contactId, context);
    return { version: call.version + 1, put: { before, after: { contactId } } };
  },
  async afterUndo(context, place, items) {
    const db = dbOf(context);
    const { rows } = await db.query<{ contact_id: string }>(
      `SELECT DISTINCT data ->> 'contactId' AS contact_id FROM phone.objects
       WHERE account_id = $1 AND sub_account_id = $2 AND kind = 'call' AND id = ANY ($3::uuid[])
         AND deleted_at IS NULL AND data ->> 'contactId' IS NOT NULL`,
      [place.accountId, place.subAccountId, items.map((item) => item.recordId)],
    );
    const ids = rows.map((row) => row.contact_id);
    const contacts = await findRecords(db, place, ids);
    if (ids.some((id) => contacts.get(id)?.deletedAt !== null)) {
      throw invalid('entryId', 'A Contact this merge would put a call back on is still in the trash. Restore the Contact first.');
    }
  },
};
