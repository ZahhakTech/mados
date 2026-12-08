// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { endEnrollments as endInEngine, moveEnrollments } from '@mados/engine';
import { loadFields } from '@mados/record-core';
import { ToolError, type ToolContext } from '@mados/tools';
import { exits } from '../definition.ts';
import { endEnrollments, enrollmentsHere, findEnrollments, logEntry, type EnrollmentRow } from '../enrollments.ts';
import { GOAL_EVENTS, WAIT_EVENTS, type Firing } from '../listen.ts';
import { checkId, type Pinned } from '../program.ts';
import { factsOf } from '../running.ts';
import { Definition, type LogEntry, type Step } from '../schemas.ts';
import { dbOf, findWorkflow, scopeOf, versionOf } from '../store.ts';
import { GOAL_MET, endTest, ended, testResults } from './ab-tests.ts';
import type { WorkflowsDeps } from './common.ts';
import { choiceOf, waitingAt } from './steps.ts';

const same = (a: unknown, b: unknown) => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

function goalMet(definition: Definition, firings: readonly Firing[]): { goal: Extract<Step, { kind: 'goal' }>; why: string } | null {
  for (const step of definition.steps) {
    if (step.kind !== 'goal' || step.disabled) continue;
    const { tag, event } = step.condition;
    if (tag !== undefined && firings.some((f) => f.kind === 'tag.added' && same(f.facts['tag'], tag))) return { goal: step, why: `the tag ${tag} was added` };
    const kind = event === undefined ? undefined : GOAL_EVENTS[event];
    if (kind !== undefined && firings.some((f) => f.kind === kind)) return { goal: step, why: `a ${event} came` };
  }
  return null;
}

function ahead(definition: Definition, from: string, to: string): boolean {
  const byId = new Map(definition.steps.map((step) => [step.id, step]));
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length) {
    const id = queue.shift() as string;
    if (id === to) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    const step = byId.get(id);
    if (step) for (const next of exits(step)) if (next) queue.push(next);
  }
  return false;
}

async function fieldIds(context: ToolContext, row: EnrollmentRow, key: string): Promise<string[]> {
  if (row.record_kind === null) return [];
  const defs = await loadFields(dbOf(context), { subAccountId: row.sub_account_id, accountId: row.account_id }, row.record_kind);
  return defs.filter((d) => d.key === key).map((d) => d.id);
}

async function saveLog(context: ToolContext, row: EnrollmentRow, log: LogEntry[], change: { current: string | null; finished: boolean; waits?: boolean }): Promise<void> {
  await dbOf(context).query(
    `UPDATE workflow_enrollments e SET log = $4, current_step_id = $5, waiting_on = CASE WHEN $7 THEN e.waiting_on END,
            status = CASE WHEN $6 THEN 'finished' ELSE e.status END, ended_at = CASE WHEN $6 THEN now() ELSE e.ended_at END, row_version = row_version + 1
      WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3`,
    [row.sub_account_id, row.account_id, row.id, JSON.stringify(log), change.current, change.finished, change.waits === true],
  );
}

function callResult(f: Firing): 'answered' | 'voicemail' | 'busy' | 'user-no-answer' | 'no-answer' {
  if (f.kind === 'call.answered' || f.facts['status'] === 'answered') return 'answered';
  const status = f.facts['callStatus'];
  if (status === 'voicemail') return 'voicemail';
  if (status === 'busy') return 'busy';
  const rang = f.facts['ringFirst'];
  if (rang !== null && typeof rang === 'object' && (rang as { contactCalled?: unknown }).contactCalled === false) return 'user-no-answer';
  return 'no-answer';
}

function aiCallResult(f: Firing): 'answered' | 'voicemail' | 'busy' | 'no-answer' | 'failed' {
  const status = f.facts['callStatus'];
  if (f.facts['status'] === 'answered' && status !== 'voicemail') return 'answered';
  if (status === 'voicemail' || f.facts['status'] === 'voicemail') return 'voicemail';
  if (status === 'busy') return 'busy';
  if (status === 'failed' || status === 'blocked' || status === 'rejected') return 'failed';
  return 'no-answer';
}

export async function wakeWaiting(context: ToolContext, firings: readonly Firing[], pinnedOf: (row: EnrollmentRow) => Promise<Pinned>): Promise<number> {
  const db = dbOf(context);
  const byRecord = new Map<string, Firing[]>();
  for (const firing of firings) {
    if (firing.recordId === null) continue;
    byRecord.set(firing.recordId, [...(byRecord.get(firing.recordId) ?? []), firing]);
  }
  let moved = 0;
  for (const [recordId, list] of byRecord) {
    const active = await enrollmentsHere(db, "e.account_id = $1 AND e.record_id = $2 AND e.status = 'active' AND NOT e.test ORDER BY e.id", [context.tenant.accountId, recordId], { live: false });
    for (const seen of active) {
      const { definition } = await pinnedOf(seen);
      if (!definition.steps.some((s) => s.kind === 'goal' || s.kind === 'wait' || s.kind === 'interactive' || s.kind === 'charge' || s.kind === 'call' || s.kind === 'ai-call')) continue;
      const row = (await enrollmentsHere(db, "e.account_id = $1 AND e.id = $2 AND e.status = 'active' FOR UPDATE OF e", [context.tenant.accountId, seen.id], { live: false }))[0];
      const current = row?.current_step_id ?? null;
      if (!row || current === null) continue;
      const log = [...row.log];
      const at = waitingAt(log, current);
      const met = goalMet(definition, list);
      if (met && ahead(definition, current, met.goal.id)) {
        const next = met.goal.next ?? null;
        if (at >= 0 && current !== met.goal.id) log[at] = { ...(log[at] as LogEntry), outcome: 'skipped', reason: 'The goal was met, so the Enrollment left this step for it.' };
        if (at >= 0 && current === met.goal.id) log.splice(at, 1);
        log.push(logEntry(context.now(), met.goal.id, 'done', `The goal was met (${met.why}), so the Enrollment jumped to it and skipped the steps before it.`));
        const went = next === null ? await endInEngine(db, [row.id], { reason: 'goal met' }) : await moveEnrollments(db, [row.id], next);
        if (went.length === 0) continue;
        await saveLog(context, row, log, { current: next, finished: next === null });
        moved++;
        continue;
      }
      const step = definition.steps.find((s) => s.id === current);
      if (step?.kind === 'interactive' && at >= 0) {
        const entry = log[at] as LogEntry;
        const state = entry.output !== null && typeof entry.output === 'object' ? (entry.output as Record<string, unknown>) : {};
        const since = Date.parse(typeof state['since'] === 'string' ? state['since'] : entry.at);
        let met: { index: number; choice: string | null; messageId: unknown } | null = null;
        for (const f of list) {
          if (f.kind !== 'message.received' || (typeof f.facts['at'] === 'string' && Date.parse(f.facts['at']) < since - 1_000)) continue;
          const index = choiceOf(step, f.facts['body']);
          if (index !== null) {
            met = { index, choice: step.choices[index] ?? null, messageId: f.facts['messageId'] ?? null };
            break;
          }
        }
        if (met === null) continue;
        log[at] = { ...entry, output: { ...state, met } };
        await saveLog(context, row, log, { current, finished: false, waits: true });
        if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
        continue;
      }
      if (step?.kind === 'charge' && at >= 0) {
        const entry = log[at] as LogEntry;
        const state = entry.output !== null && typeof entry.output === 'object' ? (entry.output as Record<string, unknown>) : {};
        const settled = list.find((f) => f.kind === 'payment.settled' && f.facts['paymentId'] === state['paymentId']);
        if (!settled) continue;
        log[at] = { ...entry, output: { ...state, settled: settled.facts['status'] ?? null, reason: settled.facts['reason'] ?? null } };
        await saveLog(context, row, log, { current, finished: false, waits: true });
        if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
        continue;
      }
      if (step?.kind === 'call' && at >= 0) {
        const entry = log[at] as LogEntry;
        const state = entry.output !== null && typeof entry.output === 'object' ? (entry.output as Record<string, unknown>) : {};
        const heard = list.find((f) => (f.kind === 'call.answered' || f.kind === 'call.ended') && f.facts['callId'] === state['callId']);
        if (!heard || typeof state['callId'] !== 'string') continue;
        log[at] = { ...entry, output: { ...state, result: callResult(heard) } };
        await saveLog(context, row, log, { current, finished: false, waits: true });
        if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
        continue;
      }
      if (step?.kind === 'ai-call' && at >= 0) {
        const entry = log[at] as LogEntry;
        const state = entry.output !== null && typeof entry.output === 'object' ? (entry.output as Record<string, unknown>) : {};
        const ended = list.find((f) => f.kind === 'call.ended' && f.facts['callId'] === state['callId']);
        if (!ended || typeof state['callId'] !== 'string') continue;
        log[at] = { ...entry, output: { ...state, result: aiCallResult(ended), seconds: Number(ended.facts['talkSeconds'] ?? ended.facts['seconds'] ?? 0) } };
        await saveLog(context, row, log, { current, finished: false, waits: true });
        if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
        continue;
      }
      if (step?.kind !== 'wait' || at < 0) continue;
      const entry = log[at] as LogEntry;
      const state = entry.output !== null && typeof entry.output === 'object' ? (entry.output as Record<string, unknown>) : {};
      const bookingId = factsOf(row)['bookingId'];
      const occurrenceDate = factsOf(row)['occurrenceDate'] ?? null;
      const ours = (f: Firing) => f.facts['bookingId'] === bookingId && ((f.facts['occurrenceDate'] ?? null) === null || f.facts['occurrenceDate'] === occurrenceDate);
      const booking = step.until?.appointment === undefined || typeof bookingId !== 'string' ? undefined : list.findLast((f) => (f.kind === 'appointment.rescheduled' || f.kind === 'appointment.cancelled') && ours(f));
      if (booking) {
        const appointment = booking.kind === 'appointment.cancelled' ? { cancelled: true } : { start: booking.facts['start'] ?? null };
        log[at] = { ...entry, output: { ...state, appointment } };
        await saveLog(context, row, log, { current, finished: false, waits: true });
        if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
        continue;
      }
      const kind = step.event === undefined ? undefined : WAIT_EVENTS[step.event.kind];
      const since = Date.parse(typeof state['since'] === 'string' ? state['since'] : entry.at);
      const linkId = step.event?.kind === 'link-click' ? step.event.linkId : undefined;
      const event =
        kind === undefined
          ? undefined
          : list.find((f) => f.kind === kind && (typeof f.facts['at'] !== 'string' || Date.parse(f.facts['at']) >= since - 1_000) && (linkId === undefined || f.facts['linkId'] === linkId));
      const field = step.until?.field?.name;
      const names = field === undefined ? [] : [field, `fields.${field}`, ...(await fieldIds(context, row, field))];
      const changed = field !== undefined && list.some((f) => f.kind === 'record.field-changed' && names.includes(String(f.facts['field'])));
      if (!event && !changed) continue;
      if (event) {
        log[at] = { ...entry, output: { ...state, met: { kind: event.kind, eventId: event.facts['eventId'] ?? null, at: event.facts['at'] ?? null } } };
        await saveLog(context, row, log, { current, finished: false, waits: true });
      }
      if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
    }
  }
  return moved;
}

export async function wakeConditionWaits(context: ToolContext, recordId: string, pinnedOf: (row: EnrollmentRow) => Promise<Pinned>): Promise<number> {
  const db = dbOf(context);
  let moved = 0;
  const active = await enrollmentsHere(db, "e.account_id = $1 AND e.record_id = $2 AND e.status = 'active' AND NOT e.test ORDER BY e.id", [context.tenant.accountId, recordId], { live: false });
  for (const seen of active) {
    const { definition } = await pinnedOf(seen);
    if (!definition.steps.some((s) => s.kind === 'wait' && !s.disabled && s.conditions !== undefined)) continue;
    const row = (await enrollmentsHere(db, "e.account_id = $1 AND e.id = $2 AND e.status = 'active' FOR UPDATE OF e", [context.tenant.accountId, seen.id], { live: false }))[0];
    const current = row?.current_step_id ?? null;
    if (!row || current === null || waitingAt(row.log, current) < 0) continue;
    const step = definition.steps.find((s) => s.id === current);
    if (step?.kind !== 'wait' || step.conditions === undefined) continue;
    if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
  }
  return moved;
}

export async function wakePostApprovals(context: ToolContext, firings: readonly Firing[], pinnedOf: (row: EnrollmentRow) => Promise<Pinned>): Promise<number> {
  const db = dbOf(context);
  let moved = 0;
  for (const firing of firings) {
    if (firing.kind !== 'campaign.decided' || typeof firing.facts['requestId'] !== 'string') continue;
    const requestId = firing.facts['requestId'];
    const waiting = await enrollmentsHere(db, "e.account_id = $1 AND e.status = 'active' AND NOT e.test AND e.waiting_on ->> 'kind' = 'approval' AND e.waiting_on ->> 'requestId' = $2 ORDER BY e.id", [context.tenant.accountId, requestId], { live: false });
    for (const seen of waiting) {
      const { definition } = await pinnedOf(seen);
      const row = (await enrollmentsHere(db, "e.account_id = $1 AND e.id = $2 AND e.status = 'active' FOR UPDATE OF e", [context.tenant.accountId, seen.id], { live: false }))[0];
      const current = row?.current_step_id ?? null;
      if (!row || current === null) continue;
      const step = definition.steps.find((s) => s.id === current);
      if (step?.kind !== 'approval' || step.about !== 'post') continue;
      const log = [...row.log];
      const at = waitingAt(log, current);
      if (at < 0) continue;
      const entry = log[at] as LogEntry;
      const state = entry.output !== null && typeof entry.output === 'object' ? (entry.output as Record<string, unknown>) : {};
      if (state['requestId'] !== requestId) continue;
      log[at] = { ...entry, output: { ...state, decided: { decision: firing.facts['decision'] ?? null, decidedBy: firing.facts['decidedBy'] ?? null, comment: firing.facts['comment'] ?? null } } };
      await saveLog(context, row, log, { current, finished: false, waits: true });
      if ((await moveEnrollments(db, [row.id], checkId(step.id))).length) moved++;
    }
  }
  return moved;
}

export async function abTestGoals(context: ToolContext, deps: WorkflowsDeps, firings: readonly Firing[], pinnedOf: (row: EnrollmentRow) => Promise<Pinned>): Promise<number> {
  const goals = new Set(Object.values(GOAL_EVENTS));
  const kindsOf = new Map<string, Set<string>>();
  for (const firing of firings) {
    if (firing.recordId === null || !goals.has(firing.kind)) continue;
    kindsOf.set(firing.recordId, new Set([...(kindsOf.get(firing.recordId) ?? []), firing.kind]));
  }
  if (kindsOf.size === 0) return 0;
  const db = dbOf(context);
  const counted = new Map<string, Set<string>>();
  for (const [recordId, kinds] of kindsOf) {
    const seen = await enrollmentsHere(db, 'e.account_id = $1 AND e.record_id = $2 AND NOT e.test ORDER BY e.id', [context.tenant.accountId, recordId], { live: false });
    for (const one of seen) {
      const { definition } = await pinnedOf(one);
      const tests = definition.steps.filter((s): s is Extract<Step, { kind: 'ab-test' }> => s.kind === 'ab-test' && !s.disabled && kinds.has(GOAL_EVENTS[s.goal.event] ?? ''));
      if (tests.length === 0) continue;
      const row = (await enrollmentsHere(db, 'e.account_id = $1 AND e.id = $2 FOR UPDATE OF e', [context.tenant.accountId, one.id], { live: false }))[0];
      if (!row) continue;
      const log = [...row.log];
      for (const test of tests) {
        const took = log.findLast((l) => l.stepId === test.id && l.branch !== null && l.reason !== GOAL_MET);
        if (!took || log.some((l) => l.stepId === test.id && l.reason === GOAL_MET)) continue;
        if (context.now() - Date.parse(took.at) > test.goal.withinDays * 86_400_000) continue;
        log.push(logEntry(context.now(), test.id, 'done', GOAL_MET, { branch: took.branch, output: { goal: test.goal.event } }));
        if (test.autoEnd) counted.set(row.workflow_id, new Set([...(counted.get(row.workflow_id) ?? []), test.id]));
      }
      if (log.length === row.log.length) continue;
      await db.query('UPDATE workflow_enrollments SET log = $4, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [row.sub_account_id, row.account_id, row.id, JSON.stringify(log)]);
    }
  }
  let endedTests = 0;
  for (const [workflowId, tests] of counted) if (await endWhenSure(context, deps, workflowId, tests)) endedTests++;
  return endedTests;
}

async function endWhenSure(context: ToolContext, deps: WorkflowsDeps, workflowId: string, tests: ReadonlySet<string>): Promise<boolean> {
  const db = dbOf(context);
  const row = await findWorkflow(db, scopeOf(context), workflowId, { lock: true });
  if (!row || row.sub_account_id === null || row.status !== 'published' || row.live_version === null) return false;
  const live = await versionOf(db, row, row.live_version);
  if (!live) return false;
  for (const step of Definition.parse(live.definition).steps) {
    if (step.kind !== 'ab-test' || !tests.has(step.id) || !step.autoEnd || step.disabled || ended(step)) continue;
    const reached = await findEnrollments(db, 'e.account_id = $1 AND e.workflow_id = $2 AND NOT e.test AND e.log @> $3::jsonb', [row.account_id, row.id, JSON.stringify([{ stepId: step.id }])]);
    const { winner } = testResults(reached, step);
    if (winner === null) continue;
    await endTest(context, deps, row, live, step, winner, true);
    return true;
  }
  return false;
}

const CLOSED_BY: Readonly<Record<string, { firing: string; fact: string; reason: string }>> = {
  'phone-menu.option': { firing: 'call.ended', fact: 'callId', reason: 'call ended' },
  'phone-menu.reached': { firing: 'call.ended', fact: 'callId', reason: 'call ended' },
  'checkout.abandoned': { firing: 'order.placed', fact: 'checkoutId', reason: 'order placed' },
};

export async function endClosedRuns(context: ToolContext, firings: readonly Firing[], pinnedOf: (row: EnrollmentRow) => Promise<Pinned>): Promise<number> {
  const db = dbOf(context);
  let ended = 0;
  for (const firing of firings) {
    if (firing.recordId === null) continue;
    for (const [kind, closes] of Object.entries(CLOSED_BY)) {
      const id = firing.facts[closes.fact];
      if (firing.kind !== closes.firing || typeof id !== 'string') continue;
      const active = await enrollmentsHere(db, "e.account_id = $1 AND e.record_id = $2 AND e.status = 'active' AND NOT e.test AND e.log -> 0 -> 'input' ->> $4 = $3 FOR UPDATE OF e", [context.tenant.accountId, firing.recordId, id, closes.fact], { live: false });
      const closed: EnrollmentRow[] = [];
      for (const row of active) {
        const { definition } = await pinnedOf(row);
        if (definition.triggers.some((t) => t.id === row.started_by.triggerId && t.kind === kind)) closed.push(row);
      }
      ended += (await endEnrollments(context, closed, closes.reason)).length;
    }
  }
  return ended;
}

export async function endOnReplies(context: ToolContext, firings: readonly Firing[], pinnedOf: (row: EnrollmentRow) => Promise<Pinned>): Promise<number> {
  const db = dbOf(context);
  let ended = 0;
  const contacts = new Set(firings.filter((f) => f.kind === 'message.received' && f.recordKind === 'contact' && f.recordId !== null).map((f) => f.recordId as string));
  for (const contactId of contacts) {
    const active = await enrollmentsHere(db, "e.account_id = $1 AND e.record_id = $2 AND e.status = 'active' AND NOT e.test FOR UPDATE OF e", [context.tenant.accountId, contactId], { live: false });
    const replied: EnrollmentRow[] = [];
    for (const row of active) if ((await pinnedOf(row)).definition.settings.endOnReply) replied.push(row);
    ended += (await endEnrollments(context, replied, 'replied')).length;
  }
  return ended;
}

const FAILED: ReadonlySet<LogEntry['outcome']> = new Set(['failed', 'stopped', 'skipped']);

export async function menuFallback(context: ToolContext, row: EnrollmentRow, definition: Definition, outcome: LogEntry['outcome']): Promise<void> {
  const visit = FAILED.has(outcome) ? menuVisit(row, definition) : null;
  if (visit !== null) await context.tools.call('calls.fallback', visit);
}

export function menuVisit(row: EnrollmentRow, definition: Definition): { id: string; fromMenu?: { id: string; revision?: number } } | null {
  const facts = factsOf(row);
  const callId = facts['callId'];
  if (typeof callId !== 'string' || !definition.triggers.some((t) => t.id === row.started_by.triggerId && t.kind === 'phone-menu.option')) return null;
  const menu = facts['ivrId'], revision = facts['menuRevision'];
  const fromMenu = typeof menu === 'string' ? { id: menu, ...(typeof revision === 'number' ? { revision } : {}) } : undefined;
  return { id: callId, ...(fromMenu ? { fromMenu } : {}) };
}

export const ERASED_EVENT = 'contacts.erased';

export const ERASED_REASON = 'Contact erased';

export const ERASURE_READ = 'contacts.erasures.get';

const PERMANENT = new Set(['invalid_input', 'forbidden']);

export async function reallyErased(context: ToolContext, contactId: string): Promise<boolean> {
  const read = await context.tools.call(ERASURE_READ, { id: contactId });
  if (read.ok) return true;
  if (read.error.code === 'not_found' || read.error.code === 'unknown_tool') return false;
  if (PERMANENT.has(read.error.code)) {
    console.error(JSON.stringify({ message: `workflows: ${ERASURE_READ} refused the erasure check for good; nothing scrubbed or ended`, contactId, subAccountId: context.tenant.subAccountId, error: read.error }));
  }
  throw new ToolError(read.error);
}

export async function endErased(context: ToolContext, contactId: string): Promise<number> {
  const rows = await enrollmentsHere(dbOf(context), "e.account_id = $1 AND e.record_id = $2 AND e.status = 'active' AND NOT e.test ORDER BY e.id FOR UPDATE OF e", [context.tenant.accountId, contactId], { live: false });
  return (await endEnrollments(context, rows, ERASED_REASON)).length;
}

export async function scrubErased(context: ToolContext, contactId: string): Promise<void> {
  const db = dbOf(context);
  const rows = await enrollmentsHere(db, 'e.account_id = $1 AND e.record_id = $2 FOR UPDATE OF e', [context.tenant.accountId, contactId], { live: false });
  for (const row of rows) {
    const log = row.log.map((entry) => ({ ...entry, input: null, output: null, reason: null, ...(entry.printed ? { printed: [] } : {}) }));
    await db.query('UPDATE workflow_enrollments SET log = $4, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [row.sub_account_id, row.account_id, row.id, JSON.stringify(log)]);
  }
  await db.query(
    `UPDATE workflow_test_runs SET steps = coalesce((SELECT jsonb_agg(jsonb_build_object('stepId', s ->> 'stepId', 'outcome', s -> 'outcome', 'branch', s -> 'branch', 'reason', NULL, 'reads', NULL, 'changes', '[]'::jsonb, 'sends', '[]'::jsonb, 'output', NULL))
                                         FROM jsonb_array_elements(steps) s), '[]'::jsonb), row_version = row_version + 1
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = $1 AND record_id = $2`,
    [context.tenant.accountId, contactId],
  );
  await db.query('SELECT public.workflows_erased_run_lines($1)', [contactId]);
}
