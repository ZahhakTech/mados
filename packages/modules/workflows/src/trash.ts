// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { holdEnrollments, resumeEnrollments, scheduleEvent } from '@mados/engine';
import { rows, type Place, type TrashMove, type UndoLine } from '@mados/record-core';
import type { ClientBase } from 'pg';

export const RECORD_TRASH_MOVED = 'workflows.record.trash-moved';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function trashedReason(kind: string | null): string {
  const noun = kind === 'contact' ? 'Contact' : kind === 'company' ? 'Company' : kind === 'opportunity' ? 'Opportunity' : 'Record';
  return `Its ${noun} is in the trash.`;
}

async function activeOn(db: ClientBase, place: Place, recordIds: readonly string[]): Promise<{ id: string; workflow_id: string }[]> {
  if (recordIds.length === 0) return [];
  return rows<{ id: string; workflow_id: string }>(
    db,
    `SELECT id, workflow_id FROM workflow_enrollments
      WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[]) AND status = 'active' AND NOT test AND deleted_at IS NULL
      ORDER BY id`,
    [place.subAccountId, place.accountId, [...new Set(recordIds)]],
  );
}

async function pausedAmong(db: ClientBase, workflowIds: readonly string[]): Promise<Set<string>> {
  if (workflowIds.length === 0) return new Set();
  const found = await rows<{ id: string }>(db, 'SELECT id FROM workflows_paused_among($1::uuid[]) AS id', [[...new Set(workflowIds)]]);
  return new Set(found.map((r) => r.id));
}

export async function followTrash(db: ClientBase, place: Place, into: readonly string[], back: readonly string[]): Promise<{ held: string[]; resumed: string[] }> {
  const held = await holdEnrollments(db, (await activeOn(db, place, into)).map((r) => r.id));
  const out = await activeOn(db, place, back);
  const paused = await pausedAmong(db, out.map((r) => r.workflow_id));
  const resumed = await resumeEnrollments(db, out.filter((r) => !paused.has(r.workflow_id)).map((r) => r.id));
  return { held, resumed };
}

export async function enrollmentsFollowingRecords(db: ClientBase, place: Place, moved: readonly TrashMove[]): Promise<{ id: string; deletedAt: string | null }[]> {
  const into = moved.filter((m) => m.was === null && m.deletedAt !== null).map((m) => m.id);
  const back = moved.filter((m) => m.was !== null && m.deletedAt === null).map((m) => m.id);
  if (into.length || back.length) await followTrash(db, place, into, back);
  return [];
}

function trashTimeOf(snapshot: unknown): string | null | undefined {
  if (snapshot === null) return 'absent';
  if (typeof snapshot !== 'object') return undefined;
  const at = (snapshot as { deletedAt?: unknown }).deletedAt;
  return typeof at === 'string' || at === null ? at : undefined;
}

async function inOwnPlace(db: ClientBase, place: Place): Promise<boolean> {
  const [here] = await rows<{ here: boolean }>(db, 'SELECT tenancy.sub_account_id() IS NOT DISTINCT FROM $1::uuid AS here', [place.subAccountId]);
  return here?.here === true;
}

export async function planTrashFollowForUndo(db: ClientBase, place: Place, lines: readonly UndoLine[]): Promise<void> {
  const ids = lines
    .filter((l) => {
      const was = trashTimeOf(l.before);
      const now = trashTimeOf(l.after);
      return was !== undefined && now !== undefined && was !== now && UUID.test(l.recordId);
    })
    .map((l) => l.recordId);
  if (ids.length === 0 || !(await inOwnPlace(db, place))) return;
  const found = await rows<{ record_id: string; record_kind: string }>(
    db,
    `SELECT DISTINCT record_id, record_kind FROM workflow_enrollments
      WHERE sub_account_id = $1 AND account_id = $2 AND record_id = ANY ($3::uuid[]) AND status = 'active' AND NOT test AND deleted_at IS NULL
      ORDER BY record_id`,
    [place.subAccountId, place.accountId, [...new Set(ids)]],
  );
  for (const f of found) {
    await scheduleEvent(db, { key: `workflows.record-trash:${f.record_id}`, type: RECORD_TRASH_MOVED, recordKind: f.record_kind, recordId: f.record_id, data: {}, at: new Date(0), now: 0 });
  }
}
