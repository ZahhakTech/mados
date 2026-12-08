// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { endEnrollments as endInEngine } from '@mados/engine';
import { EXAMPLE_ID, findRecords, rows, takeRecords } from '@mados/record-core';
import { EventJobInput, kept, type AnyTool } from '@mados/tools';
import * as z from 'zod';
import { Id } from '../schemas.ts';
import { dbOf } from '../store.ts';
import { RECORD_TRASH_MOVED, followTrash } from '../trash.ts';
import { MODULE, workflowTool } from './common.ts';
import { ERASED_EVENT, ERASURE_READ, endErased, reallyErased, scrubErased } from './wake.ts';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It acts on Enrollments, which are never copied.' } as const;

const PURGED = 'records.trash.purged';
const PURGED_REASON = 'Record purged from the trash';
const RUNS_ENDED = 'workflows.purge.runs-ended';

export function trashTools(): AnyTool[] {
  const follow = workflowTool({
    name: 'workflows.enrollments.trash.follow',
    title: "Follow a Record's Enrollments into or out of the trash",
    description:
      "The platform's own job, once an undo put a Record into the trash or took it out (an undo may write a Record back without the trash's own follow-ons): holds the Record's active Enrollments while it is in the trash, and lets them go on from where they held once it is out of it, unless their workflow is paused (those stay held until it is resumed). It reads the Record as it stands, so told twice it leaves the same state.",
    input: EventJobInput,
    output: z.object({ recordId: Id.nullable(), held: z.number().int().nonnegative(), resumed: z.number().int().nonnegative() }),
    tables: ['workflow_enrollments', 'engine.pending'],
    actionClass: 'compensatable',
    undo: { none: 'It only brings the Enrollments in line with their Record as it stands; there is nothing to take back.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    onEvents: [RECORD_TRASH_MOVED],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: RECORD_TRASH_MOVED, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const sub = context.tenant.subAccountId;
      const recordId = input.type === RECORD_TRASH_MOVED ? input.recordId : null;
      if (sub === null || recordId === null) return kept(context, { recordId, held: 0, resumed: 0 });
      const db = dbOf(context);
      const place = { subAccountId: sub, accountId: context.tenant.accountId };
      await takeRecords(db, place, [recordId]);
      const record = (await findRecords(db, place, [recordId])).get(recordId);
      if (!record) return kept(context, { recordId, held: 0, resumed: 0 });
      const trashed = record.deletedAt !== null;
      const done = await followTrash(db, place, trashed ? [recordId] : [], trashed ? [] : [recordId]);
      return kept(context, { recordId, held: done.held.length, resumed: done.resumed.length });
    },
  });

  const purged = workflowTool({
    name: 'workflows.enrollments.purge.follow',
    title: 'End the runs of Records purged from the trash',
    description:
      "The platform's own job on each purge of the trash: an Enrollment held while its Record was in the trash ends in the engine once the Record is purged for good, which takes the Enrollment's row with it. It reads which are gone from the database, never from the event, so one told twice, or late, finds nothing left. Each run that ended any says so in one event, workflows.purge.runs-ended, naming the Enrollments.",
    input: EventJobInput,
    output: z.object({ ended: z.number().int().nonnegative() }),
    tables: ['workflow_enrollments', 'engine.pending'],
    actionClass: 'irreversible',
    undo: { none: 'A purged Record never comes back, and neither does its run.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    onEvents: [PURGED],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: PURGED, recordKind: null, recordId: null }],
    handler: async (_input, context) => {
      const sub = context.tenant.subAccountId;
      if (sub === null) return kept(context, { ended: 0 });
      const db = dbOf(context);
      const gone = await rows<{ enrollment_id: string }>(
        db,
        `SELECT p.enrollment_id FROM engine.pending p
          WHERE p.sub_account_id = $1 AND p.account_id = $2 AND p.record_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM records r WHERE r.sub_account_id = p.sub_account_id AND r.account_id = p.account_id AND r.id = p.record_id)
            AND NOT EXISTS (SELECT 1 FROM workflow_enrollments e WHERE e.sub_account_id = p.sub_account_id AND e.account_id = p.account_id AND e.id = p.enrollment_id)
          ORDER BY p.enrollment_id`,
        [sub, context.tenant.accountId],
      );
      const ids = await endInEngine(
        db,
        gone.map((g) => g.enrollment_id),
        { reason: PURGED_REASON, by: { kind: context.tenant.principal.kind, id: context.tenant.principal.id } },
      );
      if (ids.length === 0) return kept(context, { ended: 0 });
      context.activity.event({ type: RUNS_ENDED, schemaVersion: 1, data: { enrollmentIds: ids } });
      return { ended: ids.length };
    },
  });

  const erased = workflowTool({
    name: 'workflows.enrollments.erase.follow',
    title: "End an erased Contact's runs",
    description:
      "The platform's own job on each erasure of a Contact: her personal data leaves every Enrollment log and test run of her in this Sub-account, then each of her Enrollments still going on ends (\"Contact erased\"), whatever its workflow's state: paused, unpublished or held while she was in the trash. It acts only once Contacts' own read says she was erased (contacts.erasures.get), and reads the Enrollments from the database, never from the event, so one told twice, or after a workflow's own handling of the same erasure, finds nothing left to end.",
    input: EventJobInput,
    output: z.object({ ended: z.number().int().nonnegative() }),
    tables: ['workflow_enrollments', 'workflow_test_runs', 'engine.pending'],
    actionClass: 'irreversible',
    undo: { none: 'An erased Contact never comes back, and neither do her runs.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    onEvents: [ERASED_EVENT],
    platformCalls: [ERASURE_READ],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: ERASED_EVENT, recordKind: 'contact', recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      if (input.recordId === null || context.tenant.subAccountId === null) return kept(context, { ended: 0 });
      if (!(await reallyErased(context, input.recordId))) return kept(context, { ended: 0 });
      await scrubErased(context, input.recordId);
      const ended = await endErased(context, input.recordId);
      return ended === 0 ? kept(context, { ended: 0 }) : { ended };
    },
  });

  return [follow, purged, erased];
}
