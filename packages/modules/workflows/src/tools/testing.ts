// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { EXAMPLE_ID, derivedId, findRecords, seesRecord, unseenIds, visitorMergeField, type RecordUndoTarget } from '@mados/record-core';
import { NeedsPerson, ToolError, uuidv7, type ToolCaller, type ToolContext } from '@mados/tools';
import { SEND_LIMIT_CHECK } from '@mados/engine';
import * as z from 'zod';
import { mergeFields, render, renderDeep, type StepValues } from '../definition.ts';
import { findEnrollments, logAsSeen, logEntry } from '../enrollments.ts';
import { IN_REACH, seesEnrolled } from './enrollments.ts';
import { Definition, Id, Key, Money, TestRun, type LogEntry, type TestStepResult } from '../schemas.ts';
import { dbOf, invalid, json, notFound, scopeOf, versionOf, workflowOr404, type Scope } from '../store.ts';
import { runCodeStep } from '../code.ts';
import { aiCall, untrustedOf } from './ai-step.ts';
import { MODULE, workflowTool, type WorkflowsDeps } from './common.ts';
import { TEST_STEP_TOOL, recordValues } from './running.ts';
import { format } from './steps.ts';

export const TEST_KIND = 'workflow-test';

interface TestRow {
  id: string;
  sub_account_id: string;
  workflow_id: string;
  record_id: string;
  real: boolean;
  status: 'running' | 'finished' | 'waiting';
  steps: TestStepResult[];
  row_version: string | number;
}

function logTest(context: ToolContext, row: TestRow): void {
  context.activity.change({
    recordKind: TEST_KIND,
    recordId: row.id,
    subAccountId: row.sub_account_id,
    before: null,
    after: json({ workflowId: row.workflow_id, recordId: row.record_id, real: row.real, status: row.status }),
    versionBefore: null,
    versionAfter: Number(row.row_version),
  });
}

export const testUndoTarget: RecordUndoTarget = {
  async lockVersion(db, place, id) {
    const { rows } = await db.query<{ row_version: string }>('SELECT row_version FROM workflow_test_runs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
    return rows[0] ? Number(rows[0].row_version) : null;
  },
  async restore(db, place, id, state) {
    const { rows } = await db.query<{ row_version: string }>(
      'UPDATE workflow_test_runs SET deleted_at = CASE WHEN $4::boolean THEN coalesce(deleted_at, now()) ELSE NULL END, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 RETURNING row_version',
      [place.subAccountId, place.accountId, id, state === null],
    );
    return { version: Number(rows[0]?.row_version ?? 0) };
  },
};

async function requireLiveRecord(context: ToolContext, scope: Scope, recordId: string): Promise<void> {
  if (scope.subAccountId === null) throw invalid('recordId', 'A test runs on a Record of a Sub-account; call it in one.');
  const place = { subAccountId: scope.subAccountId, accountId: scope.accountId };
  const record = (await findRecords(dbOf(context), place, [recordId])).get(recordId);
  if (!record || !(await seesRecord(context, place, record))) throw notFound();
  if (record.deletedAt !== null) throw invalid('recordId', 'This Record is in the trash; restore it to test on it.');
}

export function testTools(deps: WorkflowsDeps) {
  const start = workflowTool({
    name: 'workflows.test.start',
    calls: 'any',
    includes: [TEST_STEP_TOOL],
    title: 'Test a workflow',
    description:
      'Runs a workflow on one Record before publishing: dry by default (what each step would read, change and send), or for real on that Record only, each step as a run runs it. Waits stop the test unless skipWaits. A real test of a workflow that charges money needs confirm. Tests never count in stats or live Enrollments.',
    input: z.object({
      workflowId: Id,
      recordId: Id,
      eventId: z.string().optional(),
      sample: z.record(z.string(), z.unknown()).optional(),
      real: z.boolean().default(false),
      skipWaits: z.boolean().default(false),
      live: z.boolean().default(false),
      confirm: z.boolean().default(false),
    }),
    output: TestRun,
    tables: ['workflow_test_runs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ workflowId: EXAMPLE_ID, recordId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const row = await workflowOr404(db, scope, input.workflowId);
      await requireLiveRecord(context, scope, input.recordId);
      let definition = Definition.parse(row.draft);
      if (input.live) {
        if (row.live_version === null) throw invalid('live', 'This workflow has no live version to test; test the draft.');
        definition = Definition.parse((await versionOf(db, row, row.live_version))?.definition ?? {});
      }
      const pinned = { revision: row.revision, version: input.live ? row.live_version : null };
      const charge = definition.steps.find((s) => s.kind === 'charge' && !s.disabled);
      if (input.real && charge && !input.confirm) throw invalid('confirm', `Step ${charge.id} charges for real to this Record; send confirm to test the workflow for real.`);
      const id = context.operationId === null ? uuidv7() : derivedId('workflows.test', context.operationId);
      const byId = new Map(definition.steps.map((s) => [s.id, s]));
      const go = async (tools: ToolCaller): Promise<{ results: TestStepResult[]; status: TestRow['status'] }> => {
        const results: TestStepResult[] = [];
        const entry = (stepId: string | null, outcome: LogEntry['outcome'], reason: string | null, more: Parameters<typeof logEntry>[4] = {}) => logEntry(0, stepId, outcome, reason, more);
        const log: LogEntry[] = [entry(null, 'started', null, { input: input.sample ?? {} })];
        let at: string | null = definition.triggers[0]?.start ?? definition.steps[0]?.id ?? null;
        const seen = new Map<string, number>();
        while (at !== null) {
          const step = byId.get(at);
          if (!step) break;
          const count = (seen.get(at) ?? 0) + 1;
          seen.set(at, count);
          if (count > 20 || results.length > 500) {
            results.push({ stepId: step.id, outcome: 'stopped', branch: null, reason: 'The test stopped: the run loops without a wait.', reads: null, changes: [], sends: [], output: null });
            break;
          }
          if (step.kind === 'wait' && input.skipWaits && !step.disabled) {
            const reason = 'Passed at once: waits are skipped in this test.';
            results.push({ stepId: step.id, outcome: 'done', branch: null, reason, reads: null, changes: [], sends: [], output: null });
            log.push(entry(step.id, 'done', reason));
            at = step.branches?.[0]?.next ?? step.next ?? null;
            continue;
          }
          const ran = await tools.call(TEST_STEP_TOOL, { workflowId: row.id, stepId: step.id, recordId: input.recordId, testId: id, ...pinned, dry: !input.real, log }, { key: `${step.id}.${count}` });
          if (!ran.ok) {
            if (ran.error.code === 'approval_required') throw new ToolError(ran.error);
            results.push({ stepId: step.id, outcome: 'failed', branch: null, reason: ran.error.message, reads: null, changes: [], sends: [], output: null });
            break;
          }
          const { next, waiting, visitorData, trimTo, ...one } = ran.data as TestStepResult & { next: string | null; waiting: boolean; visitorData: boolean; trimTo: number | null };
          results.push(one);
          if (trimTo !== null) log.length = trimTo;
          log.push({ ...entry(step.id, one.outcome, one.reason, { branch: one.branch, output: one.output }), ...(visitorData ? { visitorData: true as const } : {}) });
          if (waiting) return { results, status: 'waiting' };
          at = next;
        }
        return { results, status: 'finished' };
      };
      const { results, status } = input.real ? await context.outside((tools) => go(tools), { again: 'kept-answers' }) : await go(context.tools);
      const { rows } = await dbOf(context).query<TestRow>(
        `INSERT INTO workflow_test_runs (sub_account_id, account_id, id, workflow_id, record_id, real, status, steps, started_by_kind, started_by_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id, sub_account_id, workflow_id, record_id, real, status, steps, row_version`,
        [scope.subAccountId, scope.accountId, id, row.id, input.recordId, input.real, status, JSON.stringify(results), context.tenant.principal.kind, context.tenant.principal.id],
      );
      const test = rows[0] as TestRow;
      logTest(context, test);
      return { id: test.id, workflowId: test.workflow_id, recordId: test.record_id, real: test.real, status: test.status, steps: test.steps };
    },
  });

  const get = workflowTool({
    name: 'workflows.test.get',
    title: 'Read a test run',
    description: 'A test run and what each step read, changed and sent (or would have).',
    input: z.object({ id: Id }),
    output: TestRun,
    tables: [],
    actionClass: 'read',
    permission: { module: MODULE, action: 'view' },
    examples: [{ id: EXAMPLE_ID }],
    handler: async (input, context) => {
      const scope = scopeOf(context);
      const { rows } = await dbOf(context).query<TestRow>(
        'SELECT id, sub_account_id, workflow_id, record_id, real, status, steps, row_version FROM workflow_test_runs WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 AND deleted_at IS NULL',
        [scope.subAccountId, scope.accountId, input.id],
      );
      const test = rows[0];
      if (!test || (await unseenIds(context, { subAccountId: test.sub_account_id, accountId: scope.accountId }, [test.record_id])).has(test.record_id)) throw notFound();
      await workflowOr404(dbOf(context), scope, test.workflow_id);
      return { id: test.id, workflowId: test.workflow_id, recordId: test.record_id, real: test.real, status: test.status, steps: test.steps };
    },
  });

  const step = workflowTool({
    name: 'workflows.test.step',
    calls: 'any',
    includes: [SEND_LIMIT_CHECK, TEST_STEP_TOOL],
    title: 'Test one step',
    description: 'Runs one step with real data: a Record, a past event, or values given. A step that sends acts for real on that Record, as a test usually does; a step that charges money needs confirm.',
    input: z.object({
      workflowId: Id,
      stepId: Key,
      recordId: Id.optional(),
      eventId: z.string().optional(),
      values: z.record(z.string(), z.unknown()).optional(),
      confirm: z.boolean().default(false),
    }),
    output: z.object({ input: z.unknown(), output: z.unknown(), error: z.string().nullable(), cost: Money.nullable(), printed: z.array(z.string()).optional() }),
    tables: ['workflow_test_runs'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    examples: [{ workflowId: EXAMPLE_ID, stepId: 'fmt1' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const row = await workflowOr404(db, scope, input.workflowId);
      const draft = Definition.parse(row.draft);
      const target = draft.steps.find((s) => s.id === input.stepId);
      if (!target) throw invalid('stepId', `This workflow has no step ${input.stepId}.`);
      if (input.recordId !== undefined) await requireLiveRecord(context, scope, input.recordId);
      if (target.kind === 'charge' && !input.confirm) {
        throw invalid('confirm', `Step ${target.id} charges for real${input.recordId ? ' to this Record' : ''}; send confirm to run it.`);
      }
      const trigger: Record<string, unknown> = { ...(input.values ?? {}) };
      if (input.eventId !== undefined) {
        const started = await findEnrollments(db, `e.account_id = $1 AND ${IN_REACH} AND e.workflow_id = $2 AND e.started_by->>'eventId' = $3 ORDER BY e.id LIMIT 50`, [scope.accountId, row.id, input.eventId], { live: false });
        let facts: unknown;
        for (const enrolled of started) {
          if (!(await seesEnrolled(context, enrolled))) continue;
          facts = (await logAsSeen(context, enrolled)).find((l) => l.stepId === null)?.input;
          break;
        }
        if (facts !== null && typeof facts === 'object') Object.assign(trigger, facts);
      }
      const { record, values, visitorFields } = input.recordId === undefined ? { record: {}, visitorFields: new Set<string>(), values: ((name: string) => (name.startsWith('trigger.') ? trigger[name.slice(8)] : undefined)) as StepValues } : await recordValues(context, input.recordId, trigger, mergeFields(target));
      let shown: unknown = renderDeep(target, values);
      let output: unknown = null;
      let error: string | null = null;
      let cost: { amountMicros: number; currency: 'USD' } | null = null;
      let printed: string[] | undefined;
      try {
        if (target.kind === 'formatter') {
          const inputs = target.inputs.map((i) => renderDeep(i, values));
          shown = { inputs, options: target.options };
          output = { [target.output]: format(target.op, inputs, target.options) };
        } else if (target.kind === 'code') {
          const inputs = renderDeep(target.inputs, values) as Record<string, unknown>;
          shown = { inputs };
          const ran = await runCodeStep(context, deps, { accountId: row.account_id, subAccountId: row.sub_account_id }, target, inputs, { onlyRecord: input.recordId ?? null });
          output = ran.run.outputs;
          error = ran.run.error;
          cost = ran.cost;
          printed = ran.run.printed;
        } else if (target.kind === 'webhook') {
          shown = { method: target.method, url: render(target.url, values), body: renderDeep(target.body ?? null, values) };
          error = 'Requests from webhook steps go out through the outbound HTTP runner, which is not connected to this server yet.';
        } else if (target.kind === 'ai') {
          const asked = aiCall(target, values, input.recordId ?? null, [], untrustedOf(draft, (name) => visitorMergeField(record, visitorFields, name)));
          shown = asked.input;
          const result = await context.tools.call(asked.tool, asked.input);
          if (!result.ok) error = result.error.message;
          else {
            const answered = result.data as { outcome: string; reason: string | null; cost: { amountMicros: number; currency: string } | null };
            output = answered;
            if (answered.outcome === 'failed') error = answered.reason;
            if (answered.cost !== null) cost = { amountMicros: answered.cost.amountMicros, currency: 'USD' };
          }
        } else {
          const ran = await context.tools.call(TEST_STEP_TOOL, { workflowId: row.id, stepId: target.id, recordId: input.recordId ?? null, testId: uuidv7(), revision: row.revision, version: null, dry: true, log: [logEntry(0, null, 'started', null, { input: trigger })] });
          if (!ran.ok) throw new ToolError(ran.error);
          const out = ran.data as TestStepResult;
          output = { outcome: out.outcome, branch: out.branch, reason: out.reason, changes: out.changes, sends: out.sends, output: out.output };
        }
      } catch (failure) {
        if (failure instanceof NeedsPerson || (failure instanceof ToolError && failure.body.code === 'approval_required')) throw failure;
        error = failure instanceof Error ? failure.message : String(failure);
        output = null;
      }
      if (Object.keys(trigger).length > 0 && shown !== null && typeof shown === 'object' && !Array.isArray(shown)) shown = { ...(shown as Record<string, unknown>), trigger };
      context.activity.event({ type: 'workflows.step-tested', schemaVersion: 1, data: json({ workflowId: row.id, stepId: target.id, recordId: input.recordId ?? null }) });
      return { input: shown, output: error === null ? output : null, error, cost, ...(printed === undefined ? {} : { printed }) };
    },
  });

  return [start, get, step];
}
