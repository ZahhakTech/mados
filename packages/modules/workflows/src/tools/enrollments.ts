// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { retryEnrollments } from '@mados/engine';
import { ACCOUNT_PLAN_LIMIT, AGENT_PRINCIPALS, EXAMPLE_ID, derivedId, findRecords, recordNames, seenIds, seesRecord, takeRecords, toCsv, unseenIds } from '@mados/record-core';
import { isInternalAgent, kept, NeedsPerson, notByAPerson, setupProblem, ToolError, uuidv7, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { SENDING_KINDS } from '../catalogue.ts';
import { ENROLLMENT_COLUMNS, endEnrollments, findEnrollments, logAsSeen, logEnrollment, logEntry, nextRunOf, toEnrollment, withEngineState, type EnrollmentRow } from '../enrollments.ts';
import { isPauseLine, pauseLines, withPauseLines } from '../pause-history.ts';
import {
  Definition,
  Enrollment,
  EnrollmentDetail,
  EnrollmentListed,
  EnrollmentStatus,
  Id,
  Instant,
  ItemResult,
  Key,
  LogEntry,
  LogFilter,
  LogRow,
  MessageStats,
  PageInput,
  VersionSummary,
  Workflow,
  WorkflowProblem,
  listParam,
  type StartedBy,
} from '../schemas.ts';
import { dbOf, findWorkflow, invalid, notFound, scopeOf, versionOf, versionsOf, versionSummary, workflowOr404, type Scope } from '../store.ts';
import { MODULE, workflowTool, type WorkflowsDeps } from './common.ts';
import { PUBLISHES, show } from './workflows.ts';
import { LOOP_REASON, startByHand } from '../running.ts';
import { endTest, testResults } from './ab-tests.ts';

export const WALLET_FUNDED = 'workflows.wallet-waits.retry';

export const walletProblem = (reason: string): boolean => /wallet/i.test(reason);

async function retryWaiting(context: ToolContext, waiting: readonly EnrollmentRow[], why: string): Promise<{ id: string; ok: true; error: null }[]> {
  const db = dbOf(context);
  const results: { id: string; ok: true; error: null }[] = [];
  for (const row of waiting) {
    const log = [...row.log, logEntry(context.now(), row.current_step_id, 'waiting', why)];
    const { rows: updated } = await db.query<EnrollmentRow>(
      `UPDATE workflow_enrollments e SET waiting_on = NULL, log = $4, row_version = row_version + 1 FROM workflows w
        WHERE w.account_id = e.account_id AND w.id = e.workflow_id AND e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3 RETURNING ${ENROLLMENT_COLUMNS}`,
      [row.sub_account_id, row.account_id, row.id, JSON.stringify(log)],
    );
    if (updated[0]) logEnrollment(context, row, updated[0]);
    results.push({ id: row.id, ok: true, error: null });
  }
  await retryEnrollments(db, waiting.map((r) => r.id));
  return results;
}

function startedBy(context: ToolContext): StartedBy {
  const { kind, id } = context.tenant.principal;
  const principal = { kind, id };
  const base = { principal, triggerId: null, eventId: null, workflowId: null };
  if (kind === 'workflow' || kind === 'workflow-ai-step') return { ...base, kind: 'workflow', workflowId: id.split('/')[0] ?? null };
  if (kind === 'app') return { ...base, kind: 'app' };
  if (kind === 'live-ai-agent') return { ...base, kind: 'live-ai-agent' };
  if (isInternalAgent(kind)) return { ...base, kind: 'connected-assistant' };
  return { ...base, kind: 'user' };
}

export const IN_REACH = 'e.sub_account_id = ANY ((SELECT tenancy.sub_account_ids())::uuid[]) AND tenancy.sub_account_live(e.account_id, e.sub_account_id)';

async function enrollmentOr404(context: ToolContext, id: string, lock = false): Promise<EnrollmentRow> {
  const db = dbOf(context);
  const scope = scopeOf(context);
  const rows = await findEnrollments(db, `e.account_id = $1 AND ${IN_REACH} AND e.id = $2 ${lock ? 'FOR UPDATE OF e' : ''}`, [scope.accountId, id]);
  const row = rows[0];
  if (!row || !(await seesEnrolled(context, row))) throw notFound();
  return row;
}

export async function seesEnrolled(context: ToolContext, row: Pick<EnrollmentRow, 'sub_account_id' | 'account_id' | 'record_id'>): Promise<boolean> {
  if (row.record_id === null) return true;
  return !(await unseenIds(context, { subAccountId: row.sub_account_id, accountId: row.account_id }, [row.record_id])).has(row.record_id);
}

const WORKFLOW_MESSAGES = 'conversations.workflow-messages.report';

const LOG_EXPORT_LIMIT = 10_000;

const pageSize = (limit: number | undefined): number => Math.min(Math.max(limit ?? 50, 1), 200);

function enrollmentAfter(cursor: string | undefined): string | null {
  if (cursor === undefined) return null;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cursor)) throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
  return cursor;
}

interface LogKey {
  at: string;
  enrollmentId: string;
  n: number;
}

const logCursor = (line: LogLine): string => Buffer.from(JSON.stringify([line.at, line.enrollmentId, line.n])).toString('base64url');

function logKeyOf(cursor: string): LogKey {
  try {
    const [at, enrollmentId, n] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as unknown[];
    if (typeof at === 'string' && typeof enrollmentId === 'string' && typeof n === 'number') return { at, enrollmentId, n };
  } catch {
  }
  throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
}

function logBefore(key: LogKey, line: LogLine): boolean {
  if (line.at !== key.at) return line.at < key.at;
  if (line.enrollmentId !== key.enrollmentId) return line.enrollmentId < key.enrollmentId;
  return line.n < key.n;
}

export const LOG_EXPORT_KIND = 'workflow-log-export';

async function seenRows(context: ToolContext, rows: readonly EnrollmentRow[]): Promise<EnrollmentRow[]> {
  const unseen = new Set<string>();
  const bySub = new Map<string, EnrollmentRow[]>();
  for (const row of rows) if (row.record_id !== null) bySub.set(row.sub_account_id, [...(bySub.get(row.sub_account_id) ?? []), row]);
  for (const [subAccountId, mine] of bySub) {
    const hidden = await unseenIds(context, { subAccountId, accountId: mine[0]?.account_id ?? scopeOf(context).accountId }, mine.map((r) => r.record_id as string));
    for (const row of mine) if (hidden.has(row.record_id as string)) unseen.add(row.id);
  }
  return rows.filter((row) => !unseen.has(row.id));
}

interface LogLine extends z.output<typeof LogEntry> {
  enrollmentId: string;
  record: { kind: string; id: string } | null;
  version: number;
  subAccountId: string;
  n: number;
}

async function logRows(context: ToolContext, input: z.output<typeof LogFilter>): Promise<LogLine[]> {
  const db = dbOf(context);
  const scope = scopeOf(context);
  if (input.from && input.to && Date.parse(input.from) > Date.parse(input.to)) throw invalid('from', 'The date filter starts after it ends: "from" is later than "to".');
  const workflow = await workflowOr404(db, scope, input.workflowId);
  if (input.recordId !== undefined && scope.subAccountId !== null) {
    const place = { subAccountId: scope.subAccountId, accountId: scope.accountId };
    const record = (await findRecords(db, place, [input.recordId])).get(input.recordId);
    if (!record || !(await seesRecord(context, place, record))) throw notFound();
  }
  const outcomes = input.outcome && input.outcome.length > 0 ? input.outcome : null;
  const only = outcomes?.length === 1 ? outcomes[0] : undefined;
  const kept = only !== undefined && !isPauseLine({ outcome: only }) ? only : undefined;
  const holds = input.stepId !== undefined || kept !== undefined ? JSON.stringify([{ ...(input.stepId === undefined ? {} : { stepId: input.stepId }), ...(kept === undefined ? {} : { outcome: kept }) }]) : null;
  const pauses = input.stepId === undefined ? await pauseLines(context, db, { accountId: workflow.account_id, id: workflow.id }) : [];
  const rows = await findEnrollments(
    db,
    `e.account_id = $1 AND ${IN_REACH} AND e.workflow_id = $2 AND ($3::uuid IS NULL OR e.id = $3) AND ($4::uuid IS NULL OR e.record_id = $4)
       AND ($5::timestamptz IS NULL OR e.started_at <= $5) AND ($6::timestamptz IS NULL OR e.ended_at IS NULL OR e.ended_at >= $6::timestamptz - interval '1 day') AND ($7::jsonb IS NULL OR e.log @> $7::jsonb)`,
    [scope.accountId, input.workflowId, input.enrollmentId ?? null, input.recordId ?? null, input.to ?? null, input.from ?? null, holds],
  );
  const from = input.from === undefined ? null : Date.parse(input.from);
  const to = input.to === undefined ? null : Date.parse(input.to);
  const lines: { line: LogLine; n: number }[] = [];
  for (const row of await seenRows(context, rows)) {
    const record = row.record_kind === null || row.record_id === null ? null : { kind: row.record_kind, id: row.record_id };
    withPauseLines(await logAsSeen(context, row), pauses, row.status === 'active').forEach(({ entry, n }) => {
      if (input.stepId !== undefined && entry.stepId !== input.stepId) return;
      if (outcomes !== null && !outcomes.includes(entry.outcome)) return;
      const at = Date.parse(entry.at);
      if ((from !== null && at < from) || (to !== null && at > to)) return;
      lines.push({ line: { ...entry, enrollmentId: row.id, record, version: row.version, subAccountId: row.sub_account_id, n }, n });
    });
  }
  lines.sort((x, y) => {
    const [a, b] = [x.line, y.line];
    return a.at !== b.at ? (a.at < b.at ? 1 : -1) : a.enrollmentId !== b.enrollmentId ? (a.enrollmentId < b.enrollmentId ? 1 : -1) : y.n - x.n;
  });
  return lines.map((l) => l.line);
}

async function withNames(context: ToolContext, lines: readonly LogLine[]): Promise<z.output<typeof LogRow>[]> {
  const db = dbOf(context);
  const names = new Map<string, string>();
  const bySub = new Map<string, string[]>();
  for (const line of lines) if (line.record !== null) bySub.set(line.subAccountId, [...(bySub.get(line.subAccountId) ?? []), line.record.id]);
  for (const [subAccountId, ids] of bySub) for (const [id, name] of await recordNames(db, subAccountId, [...new Set(ids)], context.visibility)) names.set(id, name);
  return lines.map((line) => {
    const out: z.output<typeof LogRow> & Partial<Pick<LogLine, 'version' | 'subAccountId' | 'n'>> = { ...line, recordName: line.record === null ? null : (names.get(line.record.id) ?? null) };
    delete out.version;
    delete out.subAccountId;
    delete out.n;
    return out;
  });
}

async function liveSends(db: ClientBase, scope: Scope, definition: Definition, seen = new Set<string>()): Promise<boolean> {
  if (definition.steps.some((s) => SENDING_KINDS.has(s.kind) && !s.disabled)) return true;
  for (const step of definition.steps) {
    if (step.kind !== 'workflow' || step.action !== 'add' || step.disabled) continue;
    for (const id of (step.workflowIds ?? []).filter((id) => !seen.has(id))) {
      seen.add(id);
      const row = await findWorkflow(db, scope, id);
      const live = row?.status !== 'published' || row.live_version === null ? null : await versionOf(db, row, row.live_version);
      if (live !== null && (await liveSends(db, scope, Definition.parse(live.definition ?? {}), seen))) return true;
    }
  }
  return false;
}

async function workflowFor(db: ClientBase, scope: Scope, id: string) {
  return workflowOr404(db, scope, id);
}

export function enrollmentTools(deps: WorkflowsDeps) {
  const enrol = workflowTool({
    name: 'workflows.enrol',
    title: 'Enrol Records in a workflow',
    description:
      'Adds Records to a published workflow by hand, on its live version. A Record already active in it is skipped; one that finished it enrols again only when the workflow allows re-entry. An internal agent enrolling several Records in a workflow that sends needs a person\'s approval.',
    input: z.object({ workflowId: Id, recordIds: z.array(Id).min(1) }),
    output: z.object({ enrolled: z.array(Id), skipped: z.array(z.object({ recordId: Id, reason: z.string() })), enrollments: z.array(Enrollment) }),
    tables: ['workflow_enrollments'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    principals: AGENT_PRINCIPALS,
    examples: [{ workflowId: EXAMPLE_ID, recordIds: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const ids = [...new Set(input.recordIds)];
      const place = { subAccountId: scope.subAccountId as string, accountId: scope.accountId };
      await takeRecords(db, place, ids);
      const row = await workflowOr404(db, scope, input.workflowId, { lock: true, trash: true });
      if (row.deleted_at !== null) throw setupProblem(invalid('workflowId', `The target workflow ${row.name} was deleted (it is in the trash); restore it or choose another workflow.`));
      if (row.status === 'paused') throw invalid('workflowId', 'This workflow is paused; resume it before enrolling Records.');
      if (row.status !== 'published' || row.live_version === null) throw invalid('workflowId', 'This workflow is not published; publish it before enrolling Records.');
      const live = await versionOf(db, row, row.live_version);
      const definition = Definition.parse(live?.definition ?? {});
      const sends = await liveSends(db, scope, definition);
      if (sends && ids.length > 1 && notByAPerson(context) && context.approved !== true) {
        throw new NeedsPerson('bulk-send', `Enrolling ${ids.length} Records in a workflow that sends is a bulk send.`);
      }
      const records = await findRecords(db, place, ids);
      const seen = await seenIds(context, place, records.values());
      for (const id of ids) {
        const record = records.get(id);
        if (!record || record.deletedAt !== null || !seen.has(id)) throw notFound();
      }
      const existing = await findEnrollments(db, 'e.account_id = $1 AND e.sub_account_id = $2 AND e.workflow_id = $3 AND e.record_id = ANY($4::uuid[]) AND NOT e.test', [scope.accountId, scope.subAccountId, row.id, ids], { live: false });
      const previouslyEnrolled = new Set(existing.map((e) => e.record_id));
      const active = new Set(existing.filter((e) => e.status === 'active').map((e) => e.record_id));
      const settings = definition.settings;
      const reasons = new Map<string, string>();
      const chosen = [];
      const start = definition.triggers[0]?.start ?? definition.steps[0]?.id ?? null;
      for (const id of ids) {
        if (active.has(id)) {
          reasons.set(id, 'already active');
        } else if (previouslyEnrolled.has(id) && !settings.reentry) {
          reasons.set(id, 'already went through, and the workflow does not allow re-entry');
        } else {
          chosen.push({
            record: { id, kind: records.get(id)?.kind ?? 'contact' },
            started: logEntry(context.now(), null, 'started', 'Added by hand.', { input: { recordId: id } }),
          });
        }
      }
      const made = await startByHand(context, { workflow: row, version: row.live_version, definition, startedBy: startedBy(context), start }, chosen);
      const enrolled = made.map((e) => e.record_id as string);
      const accepted = new Set(enrolled);
      const skipped = ids.filter((id) => !accepted.has(id)).map((recordId) => ({ recordId, reason: reasons.get(recordId) ?? LOOP_REASON }));
      if (made.length === 0 && !context.activity.recorded) return kept(context, { enrolled, skipped, enrollments: [] });
      return { enrolled, skipped, enrollments: made.map(toEnrollment) };
    },
  });

  const list = workflowTool({
    name: 'workflows.enrollments.list',
    title: 'List Enrollments',
    description:
      "Enrollments (enrollment history), newest first, a page at a time (cursor): a workflow's, or every workflow one Record entered, filtered by status, version, a step the log reached (with an outcome) and when they started (from and to). An active one waiting on a time says when its next step runs (nextRunAt).",
    input: PageInput.extend({
      workflowId: Id.optional(),
      recordId: Id.optional(),
      status: listParam(EnrollmentStatus).optional(),
      version: z.coerce.number().int().optional(),
      stepId: Key.optional(),
      outcome: z.string().optional(),
      from: Instant.optional(),
      to: Instant.optional(),
    }),
    output: z.object({ enrollments: z.array(EnrollmentListed.extend({ step: LogEntry.nullable().optional() })), cursor: z.string().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowId: EXAMPLE_ID }, { workflowId: EXAMPLE_ID, status: ['active'], from: '2026-11-01T00:00:00Z', limit: 25 }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      if (input.from && input.to && Date.parse(input.from) > Date.parse(input.to)) throw invalid('from', 'The date filter starts after it ends: "from" is later than "to".');
      if (input.workflowId !== undefined) await workflowFor(db, scope, input.workflowId);
      if (input.recordId !== undefined && scope.subAccountId !== null) {
        const place = { subAccountId: scope.subAccountId, accountId: scope.accountId };
        const record = (await findRecords(db, place, [input.recordId])).get(input.recordId);
        if (!record || !(await seesRecord(context, place, record))) throw notFound();
      }
      const holds = input.stepId !== undefined || input.outcome !== undefined ? JSON.stringify([{ ...(input.stepId === undefined ? {} : { stepId: input.stepId }), ...(input.outcome === undefined ? {} : { outcome: input.outcome }) }]) : null;
      const size = pageSize(input.limit);
      let after = enrollmentAfter(input.cursor);
      if (after !== null && (await db.query(`SELECT 1 FROM workflow_enrollments e WHERE e.account_id = $1 AND ${IN_REACH} AND e.id = $2`, [scope.accountId, after])).rows.length === 0) {
        throw invalid('cursor', 'This cursor is not valid; ask for the first page again.');
      }
      const seen: EnrollmentRow[] = [];
      for (;;) {
        const rows = await findEnrollments(
          db,
          `e.account_id = $1 AND ${IN_REACH} AND ($2::uuid IS NULL OR e.workflow_id = $2) AND ($3::uuid IS NULL OR e.record_id = $3)
             AND ($4::int IS NULL OR e.version = $4) AND ($5::timestamptz IS NULL OR e.started_at >= $5) AND ($6::timestamptz IS NULL OR e.started_at <= $6)
             AND (w.sub_account_id IS NOT DISTINCT FROM $7 OR $7::uuid IS NOT NULL) AND ($8::text[] IS NULL OR e.status = ANY ($8::text[])) AND ($9::jsonb IS NULL OR e.log @> $9::jsonb)
             AND ($10::uuid IS NULL OR (e.started_at, e.id) < (SELECT c.started_at, c.id FROM workflow_enrollments c WHERE c.account_id = $1 AND c.id = $10))
           ORDER BY e.started_at DESC, e.id DESC LIMIT $11`,
          [scope.accountId, input.workflowId ?? null, input.recordId ?? null, input.version ?? null, input.from ?? null, input.to ?? null, scope.subAccountId, input.status ?? null, holds, after, size + 1],
          { live: false },
        );
        for (const row of await seenRows(context, rows)) seen.push(row);
        const last = rows.at(-1);
        if (seen.length > size || rows.length <= size || last === undefined) break;
        after = last.id;
      }
      const page = seen.slice(0, size);
      const cursor = seen.length > size ? (page.at(-1)?.id ?? null) : null;
      const enrollments = [];
      for (const row of await withEngineState(db, page)) {
        let step: z.output<typeof LogEntry> | undefined;
        if (input.stepId !== undefined) {
          const last = row.log.findLastIndex((l) => l.stepId === input.stepId && (input.outcome === undefined || l.outcome === input.outcome));
          if (last !== -1) step = (await logAsSeen(context, row))[last];
        }
        enrollments.push({ ...toEnrollment(row), nextRunAt: nextRunOf(row), ...(input.stepId === undefined ? {} : { step: step ?? null }) });
      }
      return { enrollments, cursor };
    },
  });

  const get = workflowTool({
    name: 'workflows.enrollments.get',
    title: 'Read an Enrollment',
    description:
      'One Enrollment: where it is, what it waits on and when its next step runs (nextRunAt), how it started and ended, and its step log, with a line (outcome paused or resumed) where its workflow was paused or resumed while it ran.',
    input: z.object({ id: Id }),
    output: EnrollmentDetail.extend({ nextRunAt: Instant.nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: ['settings.get'],
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const row = await enrollmentOr404(context, input.id);
      const lines = await pauseLines(context, dbOf(context), { accountId: row.account_id, id: row.workflow_id });
      return { ...toEnrollment(row), nextRunAt: nextRunOf(row), log: withPauseLines(await logAsSeen(context, row), lines, row.status === 'active').map((placed) => placed.entry) };
    },
  });

  const remove = workflowTool({
    name: 'workflows.enrollments.remove',
    title: 'Remove Records from a workflow',
    description:
      "Ends active Enrollments with the reason 'removed by hand'; no further step runs. One result per Enrollment. An ended Enrollment is never resumed: enrol the Record again to start it from the beginning.",
    input: z.object({ ids: z.array(Id).min(1) }),
    output: z.object({ results: z.array(ItemResult) }),
    tables: ['workflow_enrollments'],
    actionClass: 'compensatable',
    undo: { none: 'An ended Enrollment is never resumed; enrol the Record again (workflows.enrol) to start it from the beginning.' },
    permission: { module: MODULE, action: 'edit' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const results = [];
      let ended = 0;
      const reason = context.tenant.principal.kind === 'workflow' ? 'removed by workflow' : 'removed by hand';
      for (const id of input.ids) {
        let row: EnrollmentRow;
        try {
          row = await enrollmentOr404(context, id, true);
        } catch {
          results.push({ id, ok: false, error: { code: 'not_found', message: 'Not found.' } });
          continue;
        }
        if (row.status !== 'active') {
          results.push({ id, ok: true, error: null });
          continue;
        }
        await endEnrollments(context, [row], reason);
        ended++;
        results.push({ id, ok: true, error: null });
      }
      if (ended === 0 && results.some((r) => r.ok)) return kept(context, { results });
      if (!results.some((r) => r.ok)) throw invalid('ids', `Nothing to remove: ${results.map((r) => r.error?.message).join(', ')}.`);
      return { results };
    },
  });

  const retry = workflowTool({
    name: 'workflows.enrollments.retry',
    title: 'Retry Enrollments',
    description: 'Runs again the step Enrollments wait at because of a problem, once the problem is fixed: chosen Enrollments, or every one of a workflow (at a step).',
    input: z.object({ ids: z.array(Id).optional(), workflowId: Id.optional(), stepId: Key.optional() }),
    output: z.object({ results: z.array(ItemResult) }),
    tables: ['workflow_enrollments'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ ids: [EXAMPLE_ID] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      let rows: EnrollmentRow[];
      if (input.ids !== undefined) {
        rows = [];
        for (const id of input.ids) rows.push(await enrollmentOr404(context, id, true));
      } else {
        if (input.workflowId === undefined) throw invalid('ids', 'Name the Enrollments to retry, or a workflow.');
        await workflowOr404(db, scope, input.workflowId);
        rows = await findEnrollments(db, `e.account_id = $1 AND ${IN_REACH} AND e.workflow_id = $2 AND e.status = 'active' AND ($3::text IS NULL OR e.current_step_id = $3) FOR UPDATE OF e`, [
          scope.accountId,
          input.workflowId,
          input.stepId ?? null,
        ]);
      }
      const waiting = rows.filter((r) => r.status === 'active' && r.waiting_on?.kind === 'problem');
      if (waiting.length === 0) return kept(context, { results: [] });
      return { results: await retryWaiting(context, waiting, 'Retried after a fix.') };
    },
  });

  const walletFunded = workflowTool({
    name: WALLET_FUNDED,
    title: 'Retry the steps that wait for the Wallet',
    description:
      'Runs again at once every step that waits for the Wallet to cover it, in the Sub-accounts the caller reaches, once a top-up funded it. Only a Wallet top-up calls it; one the Wallet still cannot cover waits again.',
    input: z.object({}),
    output: z.object({ results: z.array(ItemResult) }),
    scope: 'either',
    tables: ['workflow_enrollments'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    nestedIn: ['wallet.topups.create', 'wallet.client-topups.create'],
    examples: [{}],
    handler: async (_input, context) => {
      const rows = await findEnrollments(dbOf(context), `e.account_id = $1 AND ${IN_REACH} AND e.status = 'active' AND e.waiting_on->>'kind' = 'problem' FOR UPDATE OF e`, [
        scopeOf(context).accountId,
      ]);
      const waiting = rows.filter((r) => r.waiting_on !== null && walletProblem(r.waiting_on.reason));
      if (waiting.length === 0) return kept(context, { results: [] });
      return { results: await retryWaiting(context, waiting, 'The Wallet was topped up: tried again.') };
    },
  });

  const logs = workflowTool({
    name: 'workflows.logs.list',
    title: "List a workflow's step log",
    description:
      "A workflow's step log (its execution log), newest first: each step an Enrollment ran or skipped, with its outcome, and the Record it ran for, named, and a line (outcome paused or resumed) in each Enrollment's log where the workflow was paused or resumed while it ran. Filter by Enrollment, step, outcome, Record (recordId) and time (from and to, UTC instants); a page at a time (cursor). Shown as the caller's Role sees it.",
    input: PageInput.extend(LogFilter.shape),
    output: z.object({ entries: z.array(LogRow), cursor: z.string().nullable() }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    includes: ['settings.get'],
    examples: [{ workflowId: EXAMPLE_ID }, { workflowId: EXAMPLE_ID, outcome: ['failed'], from: '2026-11-01T00:00:00Z' }],
    handler: async (input, context) => {
      const entries = await logRows(context, input);
      const size = pageSize(input.limit);
      const key = input.cursor === undefined ? null : logKeyOf(input.cursor);
      const from = key === null ? 0 : entries.findIndex((line) => logBefore(key, line));
      const rest = from < 0 ? [] : entries.slice(from);
      const page = rest.slice(0, size);
      const lastLine = page.at(-1);
      return { entries: await withNames(context, page), cursor: rest.length > size && lastLine !== undefined ? logCursor(lastLine) : null };
    },
  });

  const logsExport = workflowTool({
    name: 'workflows.logs.export',
    title: "Export a workflow's step log",
    description: `Exports a workflow's step log as a CSV, with workflows.logs.list's filters and sight (every match, newest first, at most ${LOG_EXPORT_LIMIT.toLocaleString('en')}): executed on, Record, step, outcome, branch and reason; never a step's input or output. The file comes back in the answer (fileName, csv). An export is a disclosure, so an internal agent waits for a person's approval.`,
    input: LogFilter,
    output: z.object({ fileName: z.string(), csv: z.string(), count: z.number().int(), truncated: z.boolean() }),
    scope: 'either',
    tables: ['workflow_enrollments'],
    actionClass: 'irreversible',
    undo: { none: 'An export is a disclosure; it cannot be taken back.' },
    sensitive: { kind: 'bulk-export' },
    permission: { module: MODULE, action: 'export' },
    includes: ['settings.get'],
    examples: [{ workflowId: EXAMPLE_ID }, { workflowId: EXAMPLE_ID, from: '2026-11-01T00:00:00Z', to: '2026-11-30T23:59:59Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const all = await logRows(context, input);
      const rows = await withNames(context, all.slice(0, LOG_EXPORT_LIMIT));
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      const stepNames = new Map<string, string>();
      for (const version of await versionsOf(db, row)) {
        for (const step of Definition.parse(version.definition).steps) stepNames.set(`${version.number}|${step.id}`, step.name ?? step.kind);
      }
      const versionOfEnrollment = new Map(all.map((r) => [r.enrollmentId, r.version]));
      const csv = toCsv([
        ['Executed on', 'Record', 'Record id', 'Step', 'Step id', 'Outcome', 'Branch', 'Reason', 'Enrollment id'],
        ...rows.map((r) => [
          r.at,
          r.recordName ?? '',
          r.record?.id ?? '',
          r.stepId === null ? (isPauseLine(r) ? 'Workflow' : 'Trigger') : (stepNames.get(`${versionOfEnrollment.get(r.enrollmentId) ?? ''}|${r.stepId}`) ?? r.stepId),
          r.stepId ?? '',
          r.outcome,
          r.branch ?? '',
          r.reason ?? '',
          r.enrollmentId,
        ]),
      ]);
      const filters = { workflowId: input.workflowId, enrollmentId: input.enrollmentId ?? null, stepId: input.stepId ?? null, outcome: input.outcome ?? null, recordId: input.recordId ?? null, from: input.from ?? null, to: input.to ?? null };
      context.activity.change({ recordKind: LOG_EXPORT_KIND, recordId: uuidv7(), before: null, after: { ...filters, count: rows.length }, versionBefore: null, versionAfter: 1 });
      const day = new Date(context.now()).toISOString().slice(0, 10);
      return { fileName: `workflow-log-${day}.csv`, csv, count: rows.length, truncated: all.length > rows.length };
    },
  });

  const problems = workflowTool({
    name: 'workflows.problems.list',
    title: 'List workflow problems',
    description: 'What stops steps from running, one per problem (never one per Enrollment), each with the fix in plain words and how many Enrollments wait on it.',
    input: z.object({ workflowId: Id.optional() }),
    output: z.object({ problems: z.array(WorkflowProblem) }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      if (input.workflowId !== undefined) await workflowOr404(db, scopeOf(context), input.workflowId);
      const rows = await findEnrollments(db, `e.account_id = $1 AND ${IN_REACH} AND ($2::uuid IS NULL OR e.workflow_id = $2) AND e.status = 'active' AND e.waiting_on->>'kind' = 'problem'`, [
        scopeOf(context).accountId,
        input.workflowId ?? null,
      ]);
      const grouped = new Map<string, { workflowId: string; stepId: string | null; message: string; waiting: number; lastAt: string | null }>();
      for (const row of rows) {
        const message = row.waiting_on?.reason ?? 'A step cannot run.';
        const keyOf = `${row.workflow_id}|${row.current_step_id ?? ''}|${message}`;
        const at = row.log.at(-1)?.at ?? null;
        const found = grouped.get(keyOf);
        if (found) {
          found.waiting++;
          if (at !== null && (found.lastAt === null || at > found.lastAt)) found.lastAt = at;
        } else grouped.set(keyOf, { workflowId: row.workflow_id, stepId: row.current_step_id, message, waiting: 1, lastAt: at });
      }
      return {
        problems: [...grouped.entries()].map(([keyOf, p]) => ({
          id: derivedId(keyOf),
          ...p,
          fix: /publish/i.test(p.message) ? 'An Admin must publish the workflow again.' : walletProblem(p.message) ? 'Top up the Wallet.' : 'Fix what the message names, then retry the waiting Enrollments.',
          wallet: !/publish/i.test(p.message) && walletProblem(p.message),
        })),
      };
    },
  });

  const stats = workflowTool({
    name: 'workflows.stats.get',
    title: "Read a workflow's stats",
    description: 'Counts per trigger and per step (entered, waiting, done, skipped, stopped), totals, and each A/B test\'s paths with their goal rate and confidence. Test runs never count.',
    input: z.object({ workflowId: Id, from: Instant.optional(), to: Instant.optional(), version: z.coerce.number().int().optional() }),
    output: z.object({
      triggers: z.array(z.object({ id: Key, kind: z.string(), description: z.string(), enrolled: z.number().int() })),
      steps: z.array(z.object({ stepId: Key, entered: z.number().int(), waiting: z.number().int(), done: z.number().int(), skipped: z.number().int(), stopped: z.number().int() })),
      totals: z.object({ enrolled: z.number().int(), active: z.number().int(), finished: z.number().int(), ended: z.number().int() }),
      tests: z.array(z.object({ stepId: Key, paths: z.array(z.object({ branch: Key, count: z.number().int(), goalRate: z.number(), confidence: z.number() })), winner: Key.nullable() })),
    }),
    scope: 'either',
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      let definition = Definition.parse(row.draft);
      if (input.version !== undefined) {
        const version = await versionOf(db, row, input.version);
        if (!version) throw invalid('version', `This workflow has no version ${input.version}.`);
        definition = Definition.parse(version.definition);
      } else if (row.live_version !== null) {
        definition = Definition.parse((await versionOf(db, row, row.live_version))?.definition ?? row.draft);
      }
      const rows = await findEnrollments(
        db,
        `e.account_id = $1 AND ${IN_REACH} AND e.workflow_id = $2 AND NOT e.test AND ($3::int IS NULL OR e.version = $3) AND ($4::timestamptz IS NULL OR e.started_at >= $4) AND ($5::timestamptz IS NULL OR e.started_at <= $5)`,
        [row.account_id, row.id, input.version ?? null, input.from ?? null, input.to ?? null],
      );
      const steps = definition.steps.map((step) => {
        const counts = { stepId: step.id, entered: 0, waiting: 0, done: 0, skipped: 0, stopped: 0 };
        for (const e of rows) {
          const mine = e.log.filter((l) => l.stepId === step.id);
          if (mine.length || e.current_step_id === step.id) counts.entered++;
          if (e.status === 'active' && e.current_step_id === step.id) counts.waiting++;
          const last = mine.at(-1)?.outcome;
          if (last === 'done' || last === 'branched') counts.done++;
          if (last === 'skipped' || last === 'switched-off') counts.skipped++;
          if (last === 'stopped' || last === 'failed') counts.stopped++;
        }
        return counts;
      });
      const triggers = definition.triggers.map((t) => ({
        id: t.id,
        kind: t.kind,
        description: t.kind,
        enrolled: rows.filter((e) => e.started_by.triggerId === t.id).length,
      }));
      const tests = definition.steps.flatMap((step) => (step.kind === 'ab-test' ? [{ stepId: step.id, ...testResults(rows, step) }] : []));
      return {
        triggers,
        steps,
        totals: {
          enrolled: rows.length,
          active: rows.filter((e) => e.status === 'active').length,
          finished: rows.filter((e) => e.status === 'finished').length,
          ended: rows.filter((e) => e.status === 'ended').length,
        },
        tests,
      };
    },
  });

  const messageStats = workflowTool({
    name: 'workflows.messages.stats',
    title: "Read what workflows' messages came to",
    description:
      "For each workflow named (at most 50), what the emails and texts its steps sent came to, in a period (from and to, by when each was sent): emails sent, delivered, opened, clicked, replied, bounced and failed, texts sent, delivered, clicked and failed. A figure nobody tracks, or one the caller may not read (no view in Conversations or Email), is null. Test runs' messages count as sent messages do.",
    input: z.object({ workflowIds: listParam(Id).refine((ids) => ids.length >= 1 && ids.length <= 50, 'Name between 1 and 50 workflows.'), from: Instant.optional(), to: Instant.optional() }),
    output: z.object({ workflows: z.array(MessageStats) }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ workflowIds: [EXAMPLE_ID] }, { workflowIds: [EXAMPLE_ID], from: '2026-11-01T00:00:00Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      if (input.from && input.to && Date.parse(input.from) > Date.parse(input.to)) throw invalid('from', 'The date filter starts after it ends: "from" is later than "to".');
      const workflows: z.output<typeof MessageStats>[] = [];
      for (const id of [...new Set(input.workflowIds)]) {
        await workflowOr404(db, scope, id, { trash: true });
        const answer = await context.tools.call(WORKFLOW_MESSAGES, { workflowId: id, ...(input.from === undefined ? {} : { from: input.from }), ...(input.to === undefined ? {} : { to: input.to }) }, { key: id });
        if (answer.ok) workflows.push({ workflowId: id, ...(answer.data as Omit<z.output<typeof MessageStats>, 'workflowId'>) });
        else if (answer.error.code === 'unknown_tool' || answer.error.code === 'forbidden') workflows.push({ workflowId: id, email: null, sms: null });
        else throw new ToolError(answer.error);
      }
      return { workflows };
    },
  });

  const abEnd = workflowTool({
    name: 'workflows.ab-tests.end',
    title: 'End an A/B test',
    description: 'Publishes a new version that sends everyone to the winning path; Enrollments already on a path keep it. An internal assistant needs a person\'s approval.',
    input: z.object({ workflowId: Id, stepId: Key, winner: Key }),
    output: z.object({ workflow: Workflow, version: VersionSummary }),
    scope: 'either',
    tables: ['workflows', 'workflow_versions'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'publish' },
    sensitive: PUBLISHES,
    includes: [ACCOUNT_PLAN_LIMIT],
    examples: [{ workflowId: EXAMPLE_ID, stepId: 'test1', winner: 'a' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId, { lock: true });
      if (row.live_version === null) throw invalid('workflowId', 'This workflow is not published, so its A/B test has not run.');
      const live = await versionOf(db, row, row.live_version);
      if (!live) throw invalid('workflowId', 'This workflow is not published, so its A/B test has not run.');
      const definition = Definition.parse(live.definition);
      const step = definition.steps.find((s) => s.id === input.stepId);
      if (!step || step.kind !== 'ab-test') throw invalid('stepId', `The live version has no A/B test ${input.stepId}.`);
      const winner = step.branches.find((b) => b.id === input.winner);
      if (!winner) throw invalid('winner', `The test has no path ${input.winner}.`);
      const reached = await findEnrollments(db, "e.account_id = $1 AND e.workflow_id = $2 AND NOT e.test AND e.log @> $3::jsonb", [row.account_id, row.id, JSON.stringify([{ stepId: input.stepId }])]);
      if (reached.length === 0) throw invalid('stepId', 'Nobody has reached this test yet, so it has no results to choose a winner from.');
      const { saved, version } = await endTest(context, deps, row, live, step, winner.id);
      return { workflow: await show(context, deps, saved), version: versionSummary(version) };
    },
  });

  const check = workflowTool({
    name: 'workflows.enrol.check',
    title: 'Check a workflow before a bulk enrolment',
    description:
      "For records.bulk.start only: whether a workflow is published and takes Records by hand now (and why not), and whether its live version sends messages.",
    input: z.object({ workflowId: Id }),
    output: z.object({ name: z.string(), enrols: z.boolean(), reason: z.string().nullable(), sends: z.boolean() }),
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    nestedIn: ['records.bulk.start'],
    examples: [{ workflowId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const row = await workflowOr404(db, scopeOf(context), input.workflowId);
      const name = String(row.name ?? '');
      if (row.status === 'paused') return { name, enrols: false, reason: 'This workflow is paused; resume it before enrolling Records.', sends: false };
      if (row.status !== 'published' || row.live_version === null) return { name, enrols: false, reason: 'This workflow is not published; publish it before enrolling Records.', sends: false };
      const live = await versionOf(db, row, row.live_version);
      return { name, enrols: true, reason: null, sends: await liveSends(db, scopeOf(context), Definition.parse(live?.definition ?? {})) };
    },
  });

  return [enrol, list, get, remove, retry, walletFunded, logs, logsExport, problems, stats, messageStats, abEnd, check];
}
