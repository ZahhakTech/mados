// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { moveEnrollmentsByHand } from '@mados/engine';
import { EXAMPLE_ID, unseenIds } from '@mados/record-core';
import { ToolError, kept } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { APPROVAL_COLUMNS, logApproval, type ApprovalRow } from '../approvals.ts';
import { enrollmentsHere, logEnrollment, logEntry, stepRunsHere, toEnrollment, withdrawWaits, withoutKeptAnswer, type EnrollmentRow } from '../enrollments.ts';
import type { Pinned } from '../program.ts';
import { Enrollment, Id, Key, type LogEntry } from '../schemas.ts';
import { dbOf, invalid, notFound } from '../store.ts';
import { MODULE, workflowTool } from './common.ts';
import { waitingAt } from './steps.ts';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It acts on Enrollments, which are never copied.' } as const;

export function movingTools(pinnedOf: (db: ClientBase, row: EnrollmentRow) => Promise<Pinned>) {
  const move = workflowTool({
    name: 'workflows.enrollments.move',
    title: 'Move an Enrollment to a step',
    description:
      "Use this to move one active Enrollment (id from workflows.enrollments.list) to a step of the workflow version it runs: it leaves the step it is at or waits at, and runs the step named at once (after a pause ends, when its workflow is paused). A message the step it left already handed on still goes; nothing is sent twice. Refused for an ended Enrollment, a step the version does not have, and while a step of it is running (try again in a moment); one already at the step named is kept as it is.",
    input: z.object({ id: Id, stepId: Key }),
    output: Enrollment,
    tables: ['workflow_enrollments', 'workflow_approval_requests'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: NOT_COPIED,
    examples: [{ id: EXAMPLE_ID, stepId: 's2' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const account = context.tenant.accountId;
      const row = (await enrollmentsHere(db, 'e.account_id = $1 AND e.id = $2 AND NOT e.test FOR UPDATE OF e', [account, input.id], { live: false }))[0];
      if (!row) throw notFound();
      const place = { subAccountId: row.sub_account_id, accountId: row.account_id };
      if (row.record_id !== null && (await unseenIds(context, place, [row.record_id])).has(row.record_id)) throw notFound();
      if (row.status !== 'active') throw invalid('id', 'This Enrollment has ended, so it cannot be moved; enrol the Record in the workflow again to start it from the beginning.');
      const { definition } = await pinnedOf(db, row);
      const target = definition.steps.find((s) => s.id === input.stepId);
      if (!target) throw invalid('stepId', `Version ${row.version} of the workflow, which this Enrollment runs, has no step ${input.stepId}; an Enrollment moves only to a step of the version it runs.`);
      const current = row.current_step_id;
      if (current === target.id) return kept(context, toEnrollment(row));
      await withdrawWaits(db, [row.id], 'moved to another step');
      const { rows: asked } = await db.query<ApprovalRow>(
        `SELECT ${APPROVAL_COLUMNS} FROM workflow_approval_requests WHERE sub_account_id = $1 AND account_id = $2 AND enrollment_id = $3 AND status = 'waiting' FOR UPDATE`,
        [row.sub_account_id, row.account_id, row.id],
      );
      for (const request of asked) {
        const { rows: closed } = await db.query<ApprovalRow>(
          `UPDATE workflow_approval_requests SET status = 'expired', version = version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING ${APPROVAL_COLUMNS}`,
          [row.sub_account_id, row.account_id, request.id],
        );
        if (closed[0]) logApproval(context, request, closed[0]);
      }
      const own = stepRunsHere(db, row.id);
      const moved = own ? [row.id] : await moveEnrollmentsByHand(db, [row.id], target.id);
      if (moved.length === 0) {
        throw new ToolError({
          code: 'operation_in_progress',
          message: 'A step of this Enrollment is running right now, so it cannot be moved this moment. Try again in a few seconds.',
          retryAfterSeconds: 5,
        });
      }
      const log: LogEntry[] = [...row.log];
      const name = target.name !== undefined && target.name !== '' ? target.name : target.id;
      const at = current === null ? -1 : waitingAt(log, current);
      const entry = at >= 0 ? log[at] : undefined;
      if (entry !== undefined) {
        const going = entry.messageId !== null ? ' Its message had already been handed on and still goes; it is not sent again.' : '';
        log[at] = { ...withoutKeptAnswer(entry), outcome: 'skipped', reason: `Left by hand: the Enrollment was moved to the step ${name}.${going}` };
      } else {
        log.push(logEntry(context.now(), current, 'skipped', `Moved by hand: the Enrollment was moved to the step ${name}.`));
      }
      await db.query('UPDATE workflow_enrollments SET current_step_id = $4, waiting_on = NULL, log = $5, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [
        row.sub_account_id,
        row.account_id,
        row.id,
        target.id,
        JSON.stringify(log),
      ]);
      const after = (await enrollmentsHere(db, 'e.account_id = $1 AND e.id = $2', [account, row.id], { live: false }))[0];
      if (!after) throw notFound();
      logEnrollment(context, row, after);
      const shown = (await enrollmentsHere(db, 'e.account_id = $1 AND e.id = $2', [account, row.id]))[0] ?? after;
      return toEnrollment(shown);
    },
  });
  return [move];
}
