// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHash } from 'node:crypto';
import { enrolByHand, enrolEvent } from '@mados/engine';
import { isUuidV7 } from '@mados/shared';
import { fixPage, uuidv7, type ToolContext } from '@mados/tools';
import { ENROLLMENT_COLUMNS, logEnrollment, type EnrollmentRow } from './enrollments.ts';
import type { Definition, LogEntry, StartedBy } from './schemas.ts';
import { dbOf, findWorkflow, saveWorkflow, type WorkflowRow } from './store.ts';

export interface StartInput {
  workflow: Pick<WorkflowRow, 'id'>;
  version: number;
  definition: Definition;
  record: { id: string; kind: string } | null;
  startedBy: StartedBy;
  started: LogEntry;
  eventId: string | null;
  start: string | null;
  skipped?: (why: 'loop-guard' | 'replayed') => void;
}

const LOOP_MOST = 5;
const LOOP_MINUTES = 10;
const AUTOMATION: readonly string[] = ['workflow', 'workflow-ai-step'];

export const loopKey = (workflowId: string): string => `workflow-loop:${workflowId}`;

export const LOOP_REASON = `the workflow kept enrolling this Record again from its own steps (more than ${LOOP_MOST} times in ${LOOP_MINUTES} minutes), so it was paused as a loop`;

const byAutomation = (startedBy: StartedBy): boolean => startedBy.principal !== null && AUTOMATION.includes(startedBy.principal.kind);

async function looping(context: ToolContext, workflowId: string, recordId: string): Promise<boolean> {
  const { rows } = await dbOf(context).query<{ n: string }>(
    `SELECT count(*) AS n FROM workflow_enrollments
      WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND record_id = $4 AND NOT test AND started_at > $5
        AND started_by -> 'principal' ->> 'kind' = ANY ($6::text[])`,
    [context.tenant.subAccountId, context.tenant.accountId, workflowId, recordId, new Date(context.now() - LOOP_MINUTES * 60_000), AUTOMATION],
  );
  return Number(rows[0]?.n ?? 0) >= LOOP_MOST;
}

async function stopLoop(context: ToolContext, workflowId: string, record: { id: string; kind: string }): Promise<void> {
  const row = await findWorkflow(dbOf(context), { accountId: context.tenant.accountId, subAccountId: context.tenant.subAccountId }, workflowId, { lock: true });
  const name = row?.name ?? 'A workflow';
  const paused = row !== null && row.status === 'published';
  if (paused) await saveWorkflow(context, row, { status: 'paused', why: { cause: 'loop' } });
  context.activity.event({
    type: 'workflows.loop.stopped',
    schemaVersion: 1,
    recordKind: record.kind,
    recordId: record.id,
    data: {
      workflowId,
      recordId: record.id,
      paused,
      attention: {
        key: loopKey(workflowId),
        kind: 'workflow-loop',
        title: `${name} ${paused ? 'was paused' : 'is stopped'}: it keeps enrolling the same Record again from its own steps`,
        detail: `${name} enrolled one Record again more than ${LOOP_MOST} times in ${LOOP_MINUTES} minutes because of its own steps (or another workflow's), as when a workflow with re-entry adds back the tag that starts it. ${paused ? 'It was paused so the loop stops; Enrollments hold where they are.' : 'The Record is not enrolled again until the loop stops.'} Change the steps or triggers so the workflow does not start itself again, then publish and resume it.`,
        fix: { label: `Open ${name}`, tool: null, input: null, url: fixPage(context.tenant.subAccountId, `automation/workflows/${workflowId}`) },
        about: { kind: 'workflow', id: workflowId },
        right: { module: 'workflows', action: 'edit' },
      },
    },
  });
}

export function replayKey(eventId: string, recordId: string | null): string {
  if (recordId === null) return eventId;
  const hash = createHash('sha256').update(`${eventId}:${recordId}`).digest('hex');
  const timed = isUuidV7(eventId);
  const hex = `${timed ? eventId.replaceAll('-', '').slice(0, 12) : hash.slice(0, 12)}${timed ? '7' : '8'}${hash.slice(13, 16)}${((Number.parseInt(hash.charAt(16), 16) & 0x3) | 0x8).toString(16)}${hash.slice(17, 32)}`;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function startEnrollment(context: ToolContext, input: StartInput): Promise<EnrollmentRow | null> {
  const db = dbOf(context);
  if (input.record !== null && byAutomation(input.startedBy) && (await looping(context, input.workflow.id, input.record.id))) {
    await stopLoop(context, input.workflow.id, input.record);
    input.skipped?.('loop-guard');
    return null;
  }
  const id = uuidv7();
  const start = input.start ?? input.definition.steps[0]?.id ?? null;
  const engine = await enrolEvent(db, { workflowId: input.workflow.id, recordId: input.record?.id ?? null, enrollmentId: id, eventId: input.eventId === null ? null : replayKey(input.eventId, input.record?.id ?? null), startStepId: start });
  if (engine === null && input.eventId !== null) {
    input.skipped?.('replayed');
    return null;
  }
  const [row] = await recordStarts(context, { ...input, start }, [{ id, record: input.record, started: input.started }]);
  return row as EnrollmentRow;
}

type ManualStart = Pick<StartInput, 'workflow' | 'version' | 'definition' | 'startedBy' | 'start'>;
type ChosenRecord = { record: { id: string; kind: string }; started: LogEntry };

export async function startByHand(context: ToolContext, input: ManualStart, chosen: ChosenRecord[]): Promise<EnrollmentRow[]> {
  if (chosen.length === 0) return [];
  if (byAutomation(input.startedBy)) {
    const rows: EnrollmentRow[] = [];
    for (const item of chosen) {
      const row = await startEnrollment(context, { ...input, ...item, eventId: null });
      if (row) rows.push(row);
    }
    return rows;
  }
  const starts = chosen.map((item) => ({ ...item, id: uuidv7() }));
  await enrolByHand(dbOf(context), input.workflow.id, input.start, starts.map((item) => ({ recordId: item.record.id, enrollmentId: item.id })));
  return recordStarts(context, input, starts);
}

async function recordStarts(context: ToolContext, input: Pick<StartInput, 'workflow' | 'version' | 'startedBy' | 'start'>, starts: { id: string; record: StartInput['record']; started: LogEntry }[]): Promise<EnrollmentRow[]> {
  const items = starts.map((s) => ({ id: s.id, kind: s.record?.kind ?? null, record: s.record?.id ?? null, log: [s.started] }));
  const { rows } = await dbOf(context).query<EnrollmentRow>(
    `WITH inserted AS (
       INSERT INTO workflow_enrollments (sub_account_id, account_id, id, workflow_id, version, record_kind, record_id, status, current_step_id, started_by, log, started_at)
       SELECT $1, $2, r.id, $3, $4, r.kind, r.record, $5, $6, $7, r.log, $8
         FROM jsonb_to_recordset($9) AS r(id uuid, kind text, record uuid, log jsonb)
       RETURNING *
     ) SELECT ${ENROLLMENT_COLUMNS} FROM inserted e LEFT JOIN workflows w ON w.account_id = e.account_id AND w.id = e.workflow_id`,
    [context.tenant.subAccountId, context.tenant.accountId, input.workflow.id, input.version, input.start === null ? 'finished' : 'active', input.start, JSON.stringify(input.startedBy), new Date(context.now()), JSON.stringify(items)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return starts.map(({ id }) => {
    const row = byId.get(id) as EnrollmentRow;
    logEnrollment(context, null, row);
    return row;
  });
}

export function factsOf(row: Pick<EnrollmentRow, 'log'>): Record<string, unknown> {
  const input = row.log.find((entry) => entry.stepId === null)?.input;
  return input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
}

