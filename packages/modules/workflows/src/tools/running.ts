// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { DEFAULT_SEND_TIMEOUT_MS, HOOK_EVENT, HOOK_TOOL, RECORDS_CHANGED, STEP_CONTROL, StepControl, WORKFLOW_CONTACT_COPY, dispatchState, holdEnrollments, noteSendStep, scheduleEvent, triggerListeners, LISTENER_EVENT, SEND_LIMIT_CHECK } from '@mados/engine';
import { EXAMPLE_ID, canSee, contactMergeValue, contactPhoneCountry, contactPhoneField, customValueField, customValuesFor, derivedId, filterEnv, findRecords, kindSpec, phoneAt, placeOf, queryRecords, takeRecords, trashedAmong, userInSubAccount, userSeesRecord, visitorFieldsOf, visitorMergeField, workflowSees, type Filter, type MergeSpot, type Place } from '@mados/record-core';
import { reachOut, type FetchAnswer } from '@mados/code-runtime';
import { secrets } from '@mados/db';
import { createHmac } from 'node:crypto';
import { fixPage, INTERNAL_AGENTS, kept, namedIds, NeedsPerson, readerAs, ToolError, uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { recordedContracts } from '../contracts.ts';
import { conditions, mergeFields, renderDeep, render, text, type StepValues } from '../definition.ts';
import { enrollmentsHere, logEntry, mergeFieldsHiddenFrom, stepRunsOn, takeEnrollment, withSight, type EnrollmentRow } from '../enrollments.ts';
import { noticeFailure } from './failures.ts';
import { firingsOf, optionsHold, type Firing } from '../listen.ts';
import { factsAsSeen, isWithheld, judgeOf, needsOf, type Judge, type Need } from '../sight.ts';
import { ZONE_READ, placeZoneOf, replanDates, replanStale, timedNow } from '../timed.ts';
import { HELD, SEND_BRANCH, STEP_APPROVAL_TOOL, STEP_TOOL, checkId, loopBodies, paysWallet, sentId, timerId, waitSeconds, waitsDays, waitsForSend, waitsInPlace, windowId, windowedStep, type Pinned } from '../program.ts';
import { factsOf, startEnrollment } from '../running.ts';
import { Definition, Id, Instant, Key, LogEntry, LogOutcome, TestStepResult, type Step, type WaitingOn } from '../schemas.ts';
import { dbOf, invalid, notFound, scopeOf, versionOf, workflowOr404 } from '../store.ts';
import { APP_ACTION_SIGNING, MODULE, workflowTool, type WorkflowsDeps } from './common.ts';
import { HOOK_RECEIVE } from './inbound.ts';
import { lackedRight, rightWords, stoppedKey } from '../publishing.ts';
import { CodeStepError, runCodeStep } from '../code.ts';
import { trashedReason } from '../trash.ts';
import { SENDING_KINDS, TRIGGER_BY_KIND, factPathOf, toolsOfStep } from '../catalogue.ts';
import { Refused, WalletRefused, act, askPerson, dataOf, findCreate, plainOf, walletWait, type Done } from './acting.ts';
import { inWords, windowShut, windowWait } from './windows.ts';
import { approval, channelWindow, commentReply, daysLater, drip, formatter, goal, holdsOn, ifElse, interactive, lateSend, loop, otherWorkflows, router, split, waitFor, waitingAt, webhook, windowZone, type StepRun } from './steps.ts';
import { ERASED_EVENT, ERASURE_READ, abTestGoals, endClosedRuns, endErased, endOnReplies, menuFallback, menuVisit, reallyErased, scrubErased, wakeConditionWaits, wakePostApprovals, wakeWaiting } from './wake.ts';
import { aiStep, untrustedOf } from './ai-step.ts';
import { movingTools } from './moving.ts';
import { MESSAGE_SKIPS, SENDING_TOOLS, keptOf, notActed, notSentOf, oneOrAll, opportunitiesOf, planOf, stepContact, targetsOf, type FoundOpportunity, type Plan } from './plans.ts';
import { own as ownKey } from '@mados/shared';

const NOT_COPIED = { snapshots: 'not-applicable', sharedItems: 'not-applicable', reason: 'It acts on Enrollments, which are never copied.' } as const;


const WEBSITE_EVENT = 'sites.tracking.event';
const WEBSITE_EVENT_READ = 'sites.tracking.events.get';

async function websiteEventOf<E extends { type: string; recordId: string | null; data: Record<string, unknown> }>(context: ToolContext, event: E): Promise<E | null> {
  if (event.type !== WEBSITE_EVENT) return event;
  const id = event.data['trackedEventId'];
  if (typeof id !== 'string') return null;
  const read = await context.tools.call(WEBSITE_EVENT_READ, { id });
  if (!read.ok) {
    if (read.error.code === 'not_found') return null;
    throw new ToolError(read.error);
  }
  const row = read.data as { name: string; url: string; path: string; host: string; properties: Record<string, unknown> | null; contactId: string | null; verified: boolean };
  if (row.contactId === null || row.contactId !== (event.recordId ?? event.data['contactId'])) return null;
  return { ...event, data: { ...event.data, name: row.name, url: row.url, path: row.path, host: row.host, properties: row.properties ?? {}, verified: row.verified } };
}

async function handToListeners(context: ToolContext, input: { eventId: string; type: string }, firings: readonly Firing[]): Promise<void> {
  if (firings.length === 0) return;
  const db = dbOf(context);
  const place = { subAccountId: context.tenant.subAccountId as string, accountId: context.tenant.accountId };
  for (const listener of await triggerListeners(db, input.type)) {
    const { seenAs } = listener;
    const sight = sightThrough(place, () => (seenAs === undefined ? Promise.resolve(null) : readerAs(context, seenAs.principal, seenAs.tool)));
    for (const [n, trigger] of listener.triggers.entries()) {
      for (const fired of firings) {
        if (fired.kind !== trigger.kind) continue;
        const firing = await sight.seen(fired);
        if (!optionsHold(trigger.options, firing)) continue;
        await scheduleEvent(db, {
          key: `${listener.key}@${input.eventId}:${n}:${firing.recordId ?? ''}`,
          type: LISTENER_EVENT,
          at: new Date(context.now()),
          now: context.now(),
          tool: listener.tool,
          recordKind: firing.recordKind,
          recordId: firing.recordId,
          data: { ...listener.data, trigger: trigger.kind, options: trigger.options, facts: firing.facts },
        });
      }
    }
  }
}

export function workflowSight(context: ToolContext, place: Place, workflowId: string): Sight {
  return sightThrough(place, () => (context.sightOf ? readerAs(context, { kind: 'workflow', id: workflowId }, STEP_TOOL) : Promise.resolve(context)));
}

export interface Sight {
  reader: () => Promise<ToolContext | null>;
  seen: (firing: Firing) => Promise<Firing>;
}

function sightThrough(place: Place, read: () => Promise<ToolContext | null>): Sight {
  let reader: ToolContext | null | undefined;
  let judge: Judge | null | undefined;
  const readerOf = async (): Promise<ToolContext | null> => {
    if (reader === undefined) reader = await read();
    return reader;
  };
  const seen = async (firing: Firing): Promise<Firing> => {
    const needs = needsOf(firing);
    if (Object.keys(needs).length === 0) return firing;
    if (judge === undefined) {
      const sees = await readerOf();
      judge = sees === null ? null : judgeOf(sees, place);
    }
    const shown = await factsAsSeen(firing.facts, needs, firing.recordKind, judge);
    return { ...firing, facts: shown.facts, needs, ...(shown.withheld.length === 0 ? {} : { withheld: [...(firing.withheld ?? []), ...shown.withheld] }) };
  };
  return { reader: readerOf, seen };
}

async function filterHolds(reader: () => Promise<ToolContext | null>, filter: unknown, firing: Firing): Promise<boolean> {
  if (filter === null || filter === undefined) return true;
  const onFacts = conditions(filter).some((c) => factPathOf(firing.kind, c.field) !== null);
  return onFacts ? nodeHolds(reader, filter, firing) : recordHolds(await reader(), filter, firing);
}

async function nodeHolds(reader: () => Promise<ToolContext | null>, node: unknown, firing: Firing): Promise<boolean> {
  const at = (node ?? {}) as Record<string, unknown>;
  if (Array.isArray(at['all'])) {
    for (const part of at['all']) if (!(await nodeHolds(reader, part, firing))) return false;
    return true;
  }
  if (Array.isArray(at['any'])) {
    for (const part of at['any']) if (await nodeHolds(reader, part, firing)) return true;
    return false;
  }
  const [leaf] = conditions(node);
  if (!leaf) return false;
  const fact = factPathOf(firing.kind, leaf.field);
  if (fact === null) return recordHolds(await reader(), leaf, firing);
  if (isWithheld(firing.withheld, fact)) return false;
  let value: unknown = firing.facts;
  for (const part of fact.split('.')) value = value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[part] : undefined;
  return holdsOn(value, leaf.op, leaf.value);
}

async function recordHolds(context: ToolContext | null, filter: unknown, firing: Firing): Promise<boolean> {
  if (context === null || firing.recordKind === null || firing.recordId === null) return false;
  const db = dbOf(context);
  const place = { subAccountId: context.tenant.subAccountId as string, accountId: context.tenant.accountId };
  try {
    const env = await filterEnv(db, place, firing.recordKind, context);
    const found = await queryRecords(db, env, context.visibility, { filter: filter as Filter, ids: [firing.recordId], limit: 1 });
    return found.broken.length === 0 && found.ids.includes(firing.recordId);
  } catch {
    return false;
  }
}

async function raiseStopped(context: ToolContext, deps: WorkflowsDeps, row: EnrollmentRow, step: Step, reason: string | null, setup: boolean): Promise<void> {
  const lost = await lackedRight(context, deps, { accountId: row.account_id, subAccountId: row.sub_account_id }, step, true);
  if (!lost && !setup) return;
  const db = dbOf(context);
  const at = [row.sub_account_id, row.account_id, row.workflow_id, step.id];
  const added = await db.query('INSERT INTO workflow_attention (sub_account_id, account_id, workflow_id, step_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', at);
  const opened = added.rowCount === 0 ? await db.query('UPDATE workflow_attention SET step_id = $4 WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND step_id IS NULL', at) : added;
  if (opened.rowCount === 0) return;
  const name = row.workflow_name ?? 'A workflow';
  const key = stoppedKey(row.workflow_id);
  const about = { kind: 'workflow', id: row.workflow_id };
  const attention = lost
    ? {
        key,
        kind: 'workflow-right-lost',
        title: `Republish ${name}: its steps that need the right to ${rightWords(lost)} are skipped`,
        detail: `${reason === null ? `The workflow may no longer ${rightWords(lost)}.` : reason} Steps of ${name} that need the right to ${rightWords(lost)} are skipped until an Admin publishes the workflow again.`,
        about,
        fix: { label: `Republish ${name}`, tool: 'workflows.publish', input: { id: row.workflow_id }, url: null },
        right: { module: MODULE, action: 'publish' },
      }
    : {
        key,
        kind: 'workflow-step-stopped',
        title: `${name} has a step that cannot run: ${reason ?? 'its setup changed'}`,
        detail: `${reason ?? 'Something the step uses is no longer set up.'} The step is stopped for every Record that reaches it until this is fixed here, or the step is changed and ${name} published again.`,
        about,
        fix: { label: `Open ${name}`, tool: null, input: null, url: fixPage(context.tenant.subAccountId, `automation/workflows/${row.workflow_id}`) },
        right: { module: MODULE, action: 'edit' },
      };
  context.activity.event({ type: lost ? 'workflows.step.right-lost' : 'workflows.step.stopped', schemaVersion: 1, data: { workflowId: row.workflow_id, stepId: step.id, ...(lost ? { right: lost } : {}), attention } });
}

async function clearStopped(context: ToolContext, row: EnrollmentRow, step: Step): Promise<void> {
  const cleared = await dbOf(context).query(
    'UPDATE workflow_attention SET step_id = NULL WHERE sub_account_id = $1 AND account_id = $2 AND workflow_id = $3 AND step_id = $4',
    [row.sub_account_id, row.account_id, row.workflow_id, step.id],
  );
  if (cleared.rowCount === 0) return;
  context.activity.event({ type: 'workflows.step.recovered', schemaVersion: 1, data: { workflowId: row.workflow_id, stepId: step.id, attentionResolved: stoppedKey(row.workflow_id) } });
}

export function runningTools(deps: WorkflowsDeps) {
  const fire = workflowTool({
    name: 'workflows.triggers.fire',
    title: 'Start workflows from an event',
    description:
      "Starts every published workflow of the Sub-account whose trigger, options and filter take this event, once per event, at the trigger's first step. The engine hands it each event a live workflow listens for; only the platform calls it.",
    input: z.object({
      eventId: Id,
      type: z.string().min(1),
      recordKind: z.string().nullable(),
      recordId: Id.nullable(),
      data: z.record(z.string(), z.unknown()),
      activityId: Id.nullable(),
      occurredAt: Instant,
    }),
    output: z.object({ enrolled: z.array(z.object({ workflowId: Id, triggerId: Key, recordId: Id.nullable(), enrollmentId: Id })) }),
    tables: ['workflow_enrollments', 'workflow_test_runs', 'workflows', 'workflow_versions'],
    actionClass: 'compensatable',
    undo: { none: 'An Enrollment a trigger started is ended with workflows.enrollments.remove.' },
    principals: ['system'],
    permission: { module: MODULE, action: 'view' },
    platformCalls: [ERASURE_READ, ZONE_READ, WEBSITE_EVENT_READ],
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: 'tickets.opened', recordKind: 'ticket', recordId: EXAMPLE_ID, data: {}, activityId: null, occurredAt: '2026-11-06T09:00:00.000Z' }],
    handler: async (input, context) => {
      if (input.type === ERASED_EVENT && input.recordId !== null) {
        if (!(await reallyErased(context, input.recordId))) return kept(context, { enrolled: [] });
        await scrubErased(context, input.recordId);
        const ended = await endErased(context, input.recordId);
        return ended === 0 ? kept(context, { enrolled: [] }) : { enrolled: [] };
      }
      await replanTimed(context, input);
      const event = await websiteEventOf(context, input);
      const firings = event === null ? [] : await firingsOf(dbOf(context), event);
      const enrolled = await enrolFirings(context, input, firings);
      await handToListeners(context, input, firings);
      const moved =
        (await wakeWaiting(context, firings, (row) => pinnedOf(dbOf(context), row))) +
        (await wakePostApprovals(context, firings, (row) => pinnedOf(dbOf(context), row))) +
        (input.type === RECORDS_CHANGED && input.recordId !== null ? await wakeConditionWaits(context, input.recordId, (row) => pinnedOf(dbOf(context), row)) : 0);
      const endedTests = await abTestGoals(context, deps, firings, (row) => pinnedOf(dbOf(context), row));
      const endedRuns = (await endClosedRuns(context, firings, (row) => pinnedOf(dbOf(context), row))) + (await endOnReplies(context, firings, (row) => pinnedOf(dbOf(context), row)));
      if (process.env['WF_DEBUG']) console.log('FIRE', input.type, JSON.stringify(firings.map((f) => [f.kind, f.recordId, f.facts['field'] ?? f.facts['tag'] ?? null])), 'moved', moved);
      return enrolled.length === 0 && endedTests === 0 && endedRuns === 0 && !context.activity.recorded ? kept(context, { enrolled: [] }) : { enrolled };
    },
  });

  async function holdTrashedRecord(db: ClientBase, row: EnrollmentRow): Promise<boolean> {
    if (row.test || !row.record_id || !(await trashedAmong(db, { subAccountId: row.sub_account_id, accountId: row.account_id }, [row.record_id])).has(row.record_id)) return false;
    await holdEnrollments(db, [row.id]);
    return true;
  }

  const copyContact = workflowTool({
    name: WORKFLOW_CONTACT_COPY,
    title: 'Run an Account workflow Copy Contact step',
    description: 'Copies the Contact enrolled in the published Account workflow into its fixed destination business and records the result on that Enrollment. Only the engine runs this step.',
    scope: 'either',
    input: z.object({ enrollmentId: Id, stepId: Key, toSubAccountId: Id }),
    output: z.object({ enrollmentId: Id, stepId: Key, outcome: LogOutcome, output: z.unknown(), [STEP_CONTROL]: StepControl.optional() }),
    tables: ['workflow_enrollments', 'workflow_attention'],
    calls: ['contacts.copy'],
    actionClass: 'reversible',
    principals: ['workflow'],
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    examples: [{ enrollmentId: EXAMPLE_ID, stepId: 'copy', toSubAccountId: EXAMPLE_ID }],
    handler: async (input, context) => {
      const permit = context.tenant.workflowContactCopy;
      if (!permit || permit.enrollmentId !== input.enrollmentId || permit.stepId !== input.stepId || permit.destinationBusinessId !== input.toSubAccountId) throw notFound();
      const db = dbOf(context);
      const row = await takeEnrollment(db, context.tenant.accountId, input.enrollmentId, () => Promise.resolve(false), permit.sourceBusinessId);
      if (!row || row.workflow_id !== context.tenant.principal.id || row.sub_account_id !== permit.sourceBusinessId) throw notFound();
      const pinned = await pinnedOf(db, row);
      const step = pinned.definition.steps.find(s => s.id === input.stepId);
      if (pinned.subAccountId !== null || step?.kind !== 'copy-contact' || step.disabled || step.toSubAccountId !== input.toSubAccountId) throw notFound();
      const respond = (outcome: 'skipped' | 'done', output: unknown, reason: string | null) => ({
        enrollmentId: row.id, stepId: step.id, outcome, output,
        ...(reason ? { [STEP_CONTROL]: { skipped: { reason } } } : {}),
      });
      if (row.status !== 'active') return kept(context, respond('skipped', null, 'The Enrollment has ended.'));
      const log = [...row.log];
      if (row.waiting_on?.kind === 'wait' && row.current_step_id !== null && row.current_step_id !== step.id) log.push(logEntry(context.now(), row.current_step_id, 'done', 'The wait is over.'));
      if (await holdTrashedRecord(db, row)) {
        const reason = `Held, as ${trashedReason(row.record_kind).replace(/^Its/, 'its')}`;
        return kept(context, { ...respond('skipped', null, reason), [STEP_CONTROL]: { goto: step.id, skipped: { reason } } });
      }
      if (stepsSinceWait(log) >= RUNAWAY_STEPS) {
        const reason = `Stopped after ${RUNAWAY_STEPS} steps without a wait: the workflow goes round without waiting, so the Enrollment ended.`;
        await raiseStopped(context, deps, row, step, reason, true);
        log.push(logEntry(context.now(), step.id, 'stopped', reason));
        return save(context, row, log, null, null, { enrollmentId: row.id, stepId: step.id, outcome: 'stopped' as const, output: null, [STEP_CONTROL]: { end: true as const } }, reason);
      }
      let reason: string | null = null;
      let output: unknown = null;
      if (context.tenant.subAccountId !== null || !context.tenant.principal.onBehalfOf) reason = 'The publisher no longer reaches the originating business.';
      else if (row.record_kind !== 'contact' || !row.record_id) reason = 'This step needs an enrolled Contact.';
      else if (row.sub_account_id === step.toSubAccountId) reason = 'The Contact is already in the destination business.';
      else {
        const result = await context.tools.call('contacts.copy', { id: row.record_id, fromSubAccountId: row.sub_account_id, toSubAccountId: step.toSubAccountId }, { asOwnAction: true });
        if (!result.ok && ['forbidden', 'not_found', 'invalid_input'].includes(result.error.code)) reason = result.error.message;
        else output = dataOf(result);
      }
      const outcome = reason ? 'skipped' : 'done';
      log.push(logEntry(context.now(), step.id, outcome, reason));
      const next = step.next ?? loopBodies(pinned.definition).get(step.id) ?? null;
      return save(context, row, log, next, null, respond(outcome, output === null ? null : { copied: true }, reason));
    },
  });

  const run = workflowTool({
    name: STEP_TOOL,
    title: 'Run a workflow step',
    description:
      "Runs one step of an Enrollment through its module's tool, as the workflow, and writes the outcome to the Enrollment's log. The engine calls it for each step; only the workflow runs it.",
    calls: 'any',
    input: z.object({ enrollmentId: Id, stepId: Key.nullable(), check: z.boolean().optional() }),
    output: z.object({ enrollmentId: Id, stepId: Key.nullable(), outcome: LogOutcome, output: z.unknown(), until: Instant.optional(), [STEP_CONTROL]: StepControl.optional() }),
    tables: ['workflow_enrollments', 'workflow_attention', 'workflow_drip_batches'],
    actionClass: 'reversible',
    principals: ['workflow', 'workflow-ai-step'],
    permission: { module: MODULE, action: 'view' },
    includes: ['apps.get', 'settings.get', 'contacts.get', 'calls.fallback', 'affiliate-programs.hold', SEND_LIMIT_CHECK],
    spends: { estimate: () => ({ amountMicros: 0, currency: 'USD', description: 'A code step run, metered by processor time and wall time' }) },
    copy: NOT_COPIED,
    examples: [{ enrollmentId: EXAMPLE_ID, stepId: 's1' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const workflowId = context.tenant.principal.id.split('/')[0];
      const takeRun = (connection: ClientBase) => takeEnrollment(connection, context.tenant.accountId, input.enrollmentId, async (seen) => {
        const step = input.stepId === null ? undefined : (await pinnedOf(connection, seen)).definition.steps.find((s) => s.id === input.stepId);
        if (step?.kind === 'affiliate' && step.action === 'add' && !step.disabled && seen.workflow_id === workflowId && seen.status === 'active' && seen.record_kind === 'contact') {
          const held = await context.tools.call('affiliate-programs.hold', { id: step.campaignId });
          if (!held.ok && held.error.code !== 'unknown_tool') throw new ToolError(held.error);
        }
        return step !== undefined && stepWrites(step, deps.catalogue());
      });
      const row = await takeRun(db);
      if (!row || row.workflow_id !== workflowId) throw notFound();
      if (row.status !== 'active') {
        return kept(context, { enrollmentId: row.id, stepId: input.stepId, outcome: 'skipped' as const, output: null, [STEP_CONTROL]: { skipped: { reason: 'The Enrollment has ended.' } } });
      }
      let on: ClientBase = db;
      let release = stepRunsOn(db, row.id);
      let wentOutside = false;
      const stepContext = new Proxy(context, {
        get: (target, prop) =>
          prop === 'outside'
            ? (work: Parameters<ToolContext['outside']>[0], options?: Parameters<ToolContext['outside']>[1]) => {
                wentOutside = true;
                return target.outside(work, options);
              }
            : (Reflect.get(target, prop, target) as unknown),
      });
      const again = async (): Promise<void> => {
        const now = dbOf(context);
        if (now === on && !wentOutside) return;
        wentOutside = false;
        const fresh = await takeRun(now);
        on = now;
        release();
        release = stepRunsOn(now, row.id);
        if (fresh) row.record_id = fresh.record_id;
      };
      try {
        const pinned = await pinnedOf(db, row);
        const { definition, contracts } = pinned;
        const log: LogEntry[] = [...row.log];
        if (row.waiting_on?.kind === 'wait' && row.current_step_id !== null && row.current_step_id !== input.stepId) log.push(logEntry(context.now(), row.current_step_id, 'done', 'The wait is over.'));
        const step = input.stepId === null ? undefined : definition.steps.find((s) => s.id === input.stepId);
        if (!step) return await save(context, row, log, null, null, { enrollmentId: row.id, stepId: input.stepId, outcome: 'done' as const, output: null });
        if (context.workWentOut !== true && await holdTrashedRecord(db, row)) {
          const at = input.check ? (waitsForSend(step) ? sentId(step.id) : checkId(step.id)) : step.id;
          return kept(context, { enrollmentId: row.id, stepId: step.id, outcome: 'skipped' as const, output: null, [STEP_CONTROL]: { goto: at, skipped: { reason: `Held, as ${trashedReason(row.record_kind).replace(/^Its/, 'its')}` } } });
        }
        if (stepsSinceWait(log) >= RUNAWAY_STEPS && !input.check) {
          const reason = `Stopped after ${RUNAWAY_STEPS} steps without a wait: the workflow goes round without waiting, so the Enrollment ended.`;
          await raiseStopped(context, deps, row, step, reason, true);
          log.push(logEntry(context.now(), step.id, 'stopped', reason));
          return await save(context, row, log, null, null, { enrollmentId: row.id, stepId: step.id, outcome: 'stopped' as const, output: null, [STEP_CONTROL]: { end: true as const } }, reason);
        }
        const back = loopBodies(definition);
        const after = (next: string | null) => next ?? back.get(step.id) ?? null;
        if (input.check && waitsForSend(step)) {
          const checked = await sendCheck(context, log, step);
          const out = { enrollmentId: row.id, stepId: step.id, outcome: checked.outcome, output: checked.output, [STEP_CONTROL]: { branch: checked.branch } };
          return await save(context, row, checked.log, checked.branch === SEND_BRANCH.on ? after(step.next ?? null) : step.id, null, out);
        }

        const { record, values: withSteps, untrusted, facts, reads } = await stepReads(context, row, definition, log, step);
        const check = input.check === true && waitsInPlace(step);
        const done = await runStep({ context: stepContext, deps, row, pinned, record, values: withSteps, untrusted, facts, log, check, again }, step);
        await again();
        if (done.messageId !== null && done.messageId !== undefined) await noteSendStep(dbOf(context), { messageId: done.messageId, enrollmentId: row.id, stepId: step.id });
        if (done.outcome === 'skipped' || done.setup) await raiseStopped(context, deps, row, step, done.reason, done.setup === true);
        if (done.outcome === 'skipped' || done.outcome === 'failed') await noticeFailure(context, row, step, done.reason);
        else if (done.outcome === 'done' || done.outcome === 'branched') await clearStopped(context, row, step);
        await menuFallback(context, row, definition, done.outcome);
        const entry = logEntry(context.now(), step.id, done.outcome, done.reason, { branch: done.branch, input: done.input, output: done.output, messageId: done.messageId, contract: contracts[step.kind] ?? 1, ...(done.printed ? { printed: done.printed } : {}) });
        if (done.visitorData || readsVisitor(step, untrusted)) entry.visitorData = true;
        if (done.replaces !== undefined && done.replaces >= 0) log[done.replaces] = entry;
        else {
          if (done.trimTo !== undefined) log.length = done.trimTo;
          log.push(entry);
        }
        const held = waitsInPlace(step) || (step.kind === 'loop' && !step.disabled) || windowedStep(step);
        const branch = done.branch ?? done.engineBranch ?? (waitsForSend(step) ? SEND_BRANCH.on : held && !done.stops ? HELD.on : null);
        const skip = done.outcome === 'skipped' && done.reason ? { skipped: { reason: done.reason.slice(0, 500) } } : {};
        const control =
          done.ended !== undefined && done.branch === null && done.engineBranch === undefined
            ? { end: true as const }
            : branch !== null
              ? { branch, ...skip }
              : done.outcome === 'skipped' && done.reason
                ? skip
                : undefined;
        const next = done.stops || done.ended !== undefined ? null : after(done.next);
        const quick = (s: Step) =>
          DECIDES.has(s.kind) && !s.disabled && !(s.kind === 'formatter' && s.writeTo !== undefined) && (reads || !readsRecord(s)) && !mergeFields(s).some(customValueField);
        if (DECIDES.has(step.kind) && !check && done.waiting === null && !done.stops && done.ended === undefined && next !== null) {
          let at: string | null = next;
          let ran = 0;
          const budget = Math.min(MOST_AT_ONCE, RUNAWAY_STEPS - 1 - stepsSinceWait(log));
          for (;;) {
            const on: Step | undefined = at === null ? undefined : definition.steps.find((s) => s.id === at);
            if (!on || !quick(on) || ran >= budget) break;
            const did = await runStep({ context: stepContext, deps, row, pinned, record, values: withSteps, untrusted, facts, log, check: false, again }, on);
            if (did.outcome === 'skipped') await raiseStopped(context, deps, row, on, did.reason, did.setup === true);
            const logged = logEntry(context.now(), on.id, did.outcome, did.reason, { branch: did.branch, input: did.input, output: did.output, messageId: did.messageId, contract: contracts[on.kind] ?? 1 });
            if (did.visitorData || readsVisitor(on, untrusted)) logged.visitorData = true;
            if (did.trimTo !== undefined) log.length = did.trimTo;
            log.push(logged);
            ran++;
            at = did.stops || did.ended !== undefined ? null : (did.next ?? back.get(on.id) ?? null);
            if (did.waiting !== null || did.stops || did.ended !== undefined) break;
          }
          if (ran > 0) {
            const out = { enrollmentId: row.id, stepId: step.id, outcome: done.outcome, output: done.output, [STEP_CONTROL]: at === null ? { end: true as const } : { goto: at } };
            return await save(context, row, log, at, null, out);
          }
        }
        const out = { enrollmentId: row.id, stepId: step.id, outcome: done.outcome, output: done.output, ...(done.until ? { until: done.until } : {}), ...(control ? { [STEP_CONTROL]: control } : {}) };
        return await save(context, row, log, next, done.waiting, out, done.ended);
      } finally {
        release();
      }
    },
  });

  const hookEnrol = workflowTool({
    name: HOOK_TOOL,
    title: 'Start a workflow from its inbound webhook',
    description:
      "Starts the workflow whose inbound webhook took a request: as the workflow, it finds the Contact the trigger's mapping names (email or phone), adds one when the trigger may, and enrols it with the values the trigger keeps. The engine hands it each request its address took; only the workflow runs it.",
    input: z.object({
      eventId: Id,
      type: z.string().min(1),
      recordKind: z.string().nullable(),
      recordId: Id.nullable(),
      data: z.record(z.string(), z.unknown()),
      activityId: Id.nullable(),
      occurredAt: Instant,
    }),
    output: z.object({ enrolled: z.array(z.object({ workflowId: Id, triggerId: Key, recordId: Id.nullable(), enrollmentId: Id })) }),
    tables: ['workflow_enrollments'],
    actionClass: 'compensatable',
    undo: { none: 'An Enrollment a trigger started is ended with workflows.enrollments.remove; a Contact it added is deleted with contacts.delete.' },
    principals: ['workflow'],
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    examples: [{ eventId: EXAMPLE_ID, type: HOOK_EVENT, recordKind: null, recordId: null, data: { email: 'ada@example.com', hook: { workflowId: EXAMPLE_ID, triggerId: 'hook' } }, activityId: EXAMPLE_ID, occurredAt: '2026-11-06T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const none = () => kept(context, { enrolled: [] });
      const hook = input.data['hook'];
      const workflowId = hook !== null && typeof hook === 'object' ? (hook as Record<string, unknown>)['workflowId'] : undefined;
      const triggerId = hook !== null && typeof hook === 'object' ? (hook as Record<string, unknown>)['triggerId'] : undefined;
      if (input.type !== HOOK_EVENT || typeof workflowId !== 'string' || workflowId !== context.tenant.principal.id.split('/')[0] || typeof triggerId !== 'string' || input.activityId === null) throw notFound();
      const { rows: took } = await db.query<{ action: string }>('SELECT action FROM activity_log WHERE account_id = tenancy.account_id() AND id = $1', [input.activityId]);
      if (took[0]?.action !== HOOK_RECEIVE) throw notFound();
      const { rows } = await db.query<{ live_version: number | null; status: string }>(
        'SELECT live_version, status FROM workflows WHERE account_id = tenancy.account_id() AND sub_account_id = tenancy.sub_account_id() AND id = $1 AND deleted_at IS NULL',
        [workflowId],
      );
      const row = rows[0];
      if (!row || row.status !== 'published' || row.live_version === null) return none();
      const version = await versionOf(db, { account_id: context.tenant.accountId, id: workflowId }, row.live_version);
      const trigger = version ? Definition.parse(version.definition).triggers.find((t) => t.id === triggerId && t.kind === 'inbound-webhook') : undefined;
      if (!trigger) return none();
      const text = (name: string) => {
        const value = input.data[name];
        return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
      };
      const email = text('email');
      const phone = text('phone');
      let contactId = (email ? await contactBy(context, 'email', email.toLowerCase()) : null) ?? (phone ? await contactBy(context, 'phone', phone) : null);
      if (!contactId && trigger.options['mayAddContacts'] === true && (email || phone)) {
        const made = (await act(context, 'contacts.upsert', { ...(email ? { email } : {}), ...(phone ? { phone } : {}), source: 'Inbound webhook' }, 'contact')) as { contact: { id: string } };
        contactId = made.contact.id;
      }
      if (!contactId) return none();
      const facts: Record<string, unknown> = { ...input.data, eventId: input.eventId, at: input.occurredAt };
      const enrolled = await enrolFirings(context, input, [{ kind: 'inbound-webhook', recordKind: 'contact', recordId: contactId, facts }]);
      return enrolled.length === 0 && !context.activity.recorded ? none() : { enrolled };
    },
  });

  const approve = workflowTool({
    name: STEP_APPROVAL_TOOL,
    title: "Ask a person before a workflow step's action",
    description:
      "Asks a person to approve what a step of a workflow an agent published is about to do: a request to an outside address under the Send limit, or deletes past its Grant's limit. Only the workflow calls it, from the step; it changes nothing itself.",
    input: z.object({ enrollmentId: Id, stepId: Key, kind: z.enum(['send-outside-limit', 'bulk-delete']), reason: z.string().min(1).max(500) }),
    output: z.object({ approved: z.boolean() }),
    tables: ['workflow_enrollments'],
    actionClass: 'irreversible',
    principals: ['workflow'],
    permission: { module: MODULE, action: 'view' },
    copy: NOT_COPIED,
    examples: [{ enrollmentId: EXAMPLE_ID, stepId: 's1', kind: 'send-outside-limit', reason: 'A webhook request to https://example.com/lead.' }],
    handler: (input, context) => {
      if (context.approved !== true) throw new NeedsPerson(input.kind, input.reason);
      return Promise.resolve(kept(context, { approved: true }));
    },
  });

  const testStep = workflowTool({
    name: TEST_STEP_TOOL,
    title: 'Run a step of a workflow test',
    description: "Runs one step of a workflow test on its Record as a run runs it, as the person testing: for real, or dry. Only workflows.test.start and workflows.test.step call it.",
    calls: 'any',
    nestedIn: ['workflows.test.start', 'workflows.test.step'],
    input: z.object({ workflowId: Id, stepId: Key, recordId: Id.nullable(), testId: Id, revision: z.number().int(), version: z.number().int().nullable(), dry: z.boolean(), log: z.array(LogEntry) }),
    output: TestStepResult.extend({ next: Key.nullable(), waiting: z.boolean(), visitorData: z.boolean(), trimTo: z.number().int().nullable() }),
    tables: ['workflow_enrollments', 'workflow_drip_batches'],
    actionClass: 'reversible',
    permission: { module: MODULE, action: 'edit' },
    copy: NOT_COPIED,
    examples: [{ workflowId: EXAMPLE_ID, stepId: 's1', recordId: EXAMPLE_ID, testId: EXAMPLE_ID, revision: 1, version: null, dry: true, log: [] }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const scope = scopeOf(context);
      const workflow = await workflowOr404(db, scope, input.workflowId);
      const version = input.version === null ? null : await versionOf(db, workflow, input.version);
      if (input.version === null ? workflow.revision !== input.revision : version === null) throw invalid('revision', 'The workflow changed while it was tested; test it again.');
      const definition = Definition.parse(version?.definition ?? workflow.draft);
      const step = definition.steps.find((s) => s.id === input.stepId);
      if (!step || scope.subAccountId === null) throw notFound();
      const place = { subAccountId: scope.subAccountId, accountId: scope.accountId };
      const found = input.recordId === null ? undefined : (await findRecords(db, place, [input.recordId])).get(input.recordId);
      const row: EnrollmentRow = {
        ...{ sub_account_id: place.subAccountId, account_id: place.accountId, id: input.testId, workflow_id: workflow.id, version: version?.number ?? 0, status: 'active', current_step_id: step.id, waiting_on: null },
        record_kind: found?.kind ?? null,
        record_id: found === undefined ? null : found.id,
        started_by: { kind: 'test', principal: { kind: context.tenant.principal.kind, id: context.tenant.principal.id }, triggerId: null, eventId: null, workflowId: null },
        ...{ started_at: new Date(context.now()), ended_at: null, end_reason: null, ended_by: null, test: true, log: input.log, row_version: 0 },
      };
      const pinned: Pinned = { definition, contracts: {}, type: workflow.type, subAccountId: workflow.sub_account_id, pins: version?.pins ?? [], windows: definition.steps.map((s) => windowId(s.id)), untilTimers: definition.steps.map((s) => timerId(s.id)) };
      const reads = await stepReads(context, row, definition, input.log, step);
      const branches = (step as { branches?: { id: string; next?: string | null }[] }).branches ?? [];
      const answer = (done: Done, sends: { channel: Extract<Step, { kind: 'send' }>['channel']; to: string; body: string }[] = []) => {
        if (!context.activity.recorded && done.waiting?.kind !== 'problem') context.activity.keep();
        return {
          stepId: step.id, outcome: done.outcome, branch: done.branch, reason: done.reason, reads: null, changes: done.calls ?? [], sends, output: done.output,
          next: done.stops || done.ended !== undefined ? null : (done.next ?? loopBodies(definition).get(step.id) ?? null),
          waiting: done.outcome === 'waiting',
          visitorData: done.visitorData === true || readsVisitor(step, reads.untrusted),
          trimTo: done.trimTo ?? null,
        };
      };
      const onward = (done: Done): Done => (done.next !== null || branches[0] === undefined ? done : { ...done, outcome: 'branched', branch: branches[0].id, next: branches[0].next ?? null });
      if (input.dry && !DECIDES.has(step.kind)) {
        const plain = plainOf((step as { next?: string | null }).next);
        if (step.disabled) return answer(plain('switched-off', 'The step is switched off.'));
        if (step.kind === 'wait') return answer(plain('waiting', 'The test waits here. Run it again with Skip waits on to pass waits at once.'));
        let plan: Plan | null;
        try {
          plan = await planOf({ context, deps, row, pinned, ...reads }, step);
        } catch (error) {
          if (!(error instanceof Refused)) throw error;
          return answer(plain('skipped', error.message));
        }
        if (plan === null) return answer(onward(plain('done')));
        if ('skip' in plan) return answer(plain('skipped', plan.skip));
        const listed = { ...plain('done'), calls: plan.calls.map((c) => ({ tool: c.tool, input: c.input })) };
        if (step.kind !== 'send') return answer(onward(listed));
        const to = text((step.channel === 'email' ? reads.record['email'] : reads.record['phone']) ?? step.address);
        return answer(listed, [{ channel: step.channel, to, body: render(step.body ?? step.subject ?? '', reads.values) }]);
      }
      if (!step.disabled && WAITS_ON_LIVE.has(step.kind)) return answer(plainOf(step.id)('waiting', 'Waits here in a live run.'));
      const ran = input.dry && step.kind === 'formatter' ? ({ ...Object.fromEntries(Object.entries(step).filter(([key]) => key !== 'writeTo')) } as Step) : step;
      const done = await runStep({ context, deps, row, pinned, ...reads, log: input.log, check: false, again: () => Promise.resolve() }, ran);
      return answer(done.engineBranch === SEND_BRANCH.sending ? { ...done, outcome: 'done', next: (step as { next?: string | null }).next ?? null } : done);
    },
  });

  return [fire, run, copyContact, hookEnrol, approve, testStep, ...movingTools(pinnedOf)];
}

export const TEST_STEP_TOOL = 'workflows.test.steps.run';

const WAITS_ON_LIVE: ReadonlySet<string> = new Set(['approval', 'drip', 'workflow']);

const RUNAWAY_STEPS = 500;

function stepsSinceWait(log: readonly LogEntry[]): number {
  let n = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    const entry = log[i];
    if (!entry || entry.stepId === null || entry.outcome === 'waiting') break;
    n++;
  }
  return n;
}

const GRANT_DELETES = 100;

async function removalsUnderGrant(context: ToolContext, workflowId: string, sponsor: string | null): Promise<number> {
  const { rows } = await dbOf(context).query<{ n: string }>(
    `SELECT count(*) AS n FROM activity_log e JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
      WHERE e.account_id = $1 AND e.at > now() - interval '30 days' AND e.undo_of IS NULL
        AND ((e.principal_kind = 'workflow' AND (e.principal_id = $2 OR e.principal_id LIKE $2 || '/%'))
          OR ($3::text IS NOT NULL AND e.principal_kind = ANY ($4::text[]) AND e.on_behalf_of = $3))
        AND l.before IS NOT NULL AND coalesce(l.before ->> 'deletedAt', l.before ->> 'deleted_at') IS NULL
        AND (l.after IS NULL OR coalesce(l.after ->> 'deletedAt', l.after ->> 'deleted_at') IS NOT NULL)`,
    [context.tenant.accountId, workflowId, sponsor, [...INTERNAL_AGENTS]],
  );
  return Number(rows[0]?.n ?? 0);
}

async function holdRemovals(context: ToolContext, row: EnrollmentRow, step: Step, removing: number): Promise<void> {
  if (context.grantId === undefined || removing === 0) return;
  const before = await removalsUnderGrant(context, row.workflow_id, context.tenant.principal.onBehalfOf ?? null);
  if (before + removing <= GRANT_DELETES) return;
  await askPerson(
    context,
    row,
    step,
    'bulk-delete',
    `The agent that published this workflow and the workflow removed ${before} Records in the last 30 days; removing ${removing} more passes the ${GRANT_DELETES} its Grant allows without a person.`,
  );
}

async function contactBy(context: ToolContext, field: 'email' | 'phone', value: string): Promise<string | null> {
  const db = dbOf(context);
  const place = { subAccountId: context.tenant.subAccountId as string, accountId: context.tenant.accountId };
  const env = await filterEnv(db, place, 'contact', context);
  const found = await queryRecords(db, env, context.visibility, { filter: { field, op: 'is', value }, sort: [{ field: 'createdAt', direction: 'asc' }], limit: 1 });
  return found.ids[0] ?? null;
}

type FiredEvent = { eventId: string; type: string; recordKind?: string | null; recordId: string | null; occurredAt?: string };

export async function enrolFirings(context: ToolContext, input: FiredEvent, firings: readonly Firing[]) {
  const db = dbOf(context);
  const sub = context.tenant.subAccountId as string;
  const enrolled: { workflowId: string; triggerId: string; recordId: string | null; enrollmentId: string }[] = [];
  if (firings.length === 0) return enrolled;
  const kinds = [...new Set(firings.map((f) => f.kind))];
  const { rows: own } = await db.query<Listener>(
    `SELECT w.id, w.live_version, v.definition FROM workflows w
       JOIN workflow_versions v ON v.account_id = w.account_id AND v.workflow_id = w.id AND v.number = w.live_version
      WHERE w.account_id = $1 AND w.sub_account_id = $2 AND w.status = 'published' AND w.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.definition -> 'triggers', '[]')) t WHERE t ->> 'kind' = ANY ($3::text[]))
      ORDER BY w.created_at, w.id`,
    [context.tenant.accountId, sub, kinds],
  );
  const { rows: account } = await db.query<Listener>('SELECT id, live_version, definition FROM workflows_account_listeners($1::text[])', [kinds]);
  const rows = [...own, ...account];
  const place = { subAccountId: sub, accountId: context.tenant.accountId };
  const recordIds = [...new Set(firings.flatMap((f) => (f.recordId === null ? [] : [f.recordId])))];
  if (rows.length > 0) await takeRecords(db, place, recordIds);
  const records = await findRecords(db, place, recordIds);
  for (const row of rows) {
    const definition = Definition.parse(row.definition);
    const started = new Set<string>();
    let sees: Awaited<ReturnType<typeof workflowSees>> | undefined;
    const sight = workflowSight(context, place, row.id);
    const tried: { told: { trigger: Definition['triggers'][number]; matched: boolean; reason: TryReason | null } | null } = { told: null };
    const missed = (trigger: Definition['triggers'][number], reason: TryReason) => {
      if (tried.told === null || !tried.told.matched) tried.told = { trigger, matched: false, reason };
    };
    for (const fired of firings) {
      const runKey = fired.recordId ?? `event:${input.eventId}`;
      if (started.has(runKey)) continue;
      const record = fired.recordId === null ? null : records.get(fired.recordId);
      if (fired.recordId !== null && (!record || record.deletedAt !== null)) continue;
      if (!definition.triggers.some((t) => t.kind === fired.kind)) continue;
      const firing = await sight.seen(fired);
      let trigger = null;
      const hook = firing.facts['hook'];
      for (const t of definition.triggers) {
        if (t.kind !== firing.kind) continue;
        if (hook !== null && typeof hook === 'object' && ((hook as Record<string, unknown>)['workflowId'] !== row.id || (hook as Record<string, unknown>)['triggerId'] !== t.id)) continue;
        if (!optionsHold(t.options, firing)) {
          missed(t, 'options');
          continue;
        }
        if (!(await filterHolds(sight.reader, t.filter, firing))) {
          missed(t, 'filter');
          continue;
        }
        trigger = t;
        break;
      }
      if (!trigger) continue;
      if (record) {
        sees ??= await workflowSees(db, context.tenant.accountId, row.id);
        if (!sees(record)) {
          missed(trigger, 'not-visible');
          continue;
        }
      }
      const taken = trigger;
      const made = await enrolOne(context, row, definition, trigger, record ? { id: record.id, kind: record.kind } : null, firing.facts, input.eventId, firing.needs, (reason) => missed(taken, reason));
      if (!made) continue;
      started.add(runKey);
      tried.told = { trigger, matched: true, reason: null };
      enrolled.push({ workflowId: row.id, triggerId: trigger.id, recordId: firing.recordId, enrollmentId: made.id });
    }
    const told = tried.told;
    if (told !== null && told.reason !== 'replayed') {
      context.activity.event({
        type: TRIGGER_TRIED,
        schemaVersion: 1,
        data: { tryId: uuidv7(), workflowId: row.id, triggerId: told.trigger.id, triggerKind: told.trigger.kind, matched: told.matched, reason: told.reason, at: input.occurredAt ?? new Date(context.now()).toISOString() },
      });
    }
  }
  return enrolled;
}

const REPLANNED: Readonly<Record<string, { kind: string; types: readonly string[] }>> = {
  contact: { kind: 'record.date', types: [RECORDS_CHANGED, 'contacts.created'] },
  task: { kind: 'task.due', types: [RECORDS_CHANGED, 'tasks.created'] },
  opportunity: { kind: 'opportunity.stale', types: [RECORDS_CHANGED, 'opportunities.created', 'opportunities.stage-changed', 'opportunities.status-changed'] },
};

async function replanTimed(context: ToolContext, input: FiredEvent): Promise<void> {
  const replanned = input.recordKind ? REPLANNED[input.recordKind] : undefined;
  const sub = context.tenant.subAccountId;
  if (replanned === undefined || input.recordId === null || sub === null || !replanned.types.includes(input.type)) return;
  const kind = replanned.kind;
  const db = dbOf(context);
  const { rows } = await db.query<Listener>(
    `SELECT w.id, w.live_version, v.definition FROM workflows w
       JOIN workflow_versions v ON v.account_id = w.account_id AND v.workflow_id = w.id AND v.number = w.live_version
      WHERE w.account_id = $1 AND w.sub_account_id = $2 AND w.status IN ('published', 'paused') AND w.deleted_at IS NULL
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(v.definition -> 'triggers', '[]')) t WHERE t ->> 'kind' = $3)`,
    [context.tenant.accountId, sub, kind],
  );
  let placeZone: { zone: string | undefined } | undefined;
  for (const row of rows) {
    const definition = Definition.parse(row.definition);
    for (const trigger of definition.triggers) {
      if (trigger.kind !== kind) continue;
      const place = { subAccountId: sub, accountId: context.tenant.accountId };
      if (kind === 'opportunity.stale') await replanStale(db, place, row.id, trigger, [input.recordId]);
      else await replanDates(db, place, row.id, definition, trigger, [input.recordId], (placeZone ??= { zone: await placeZoneOf(context) }).zone);
    }
  }
}

export async function enrolOne(
  context: ToolContext,
  row: Listener,
  definition: Definition,
  trigger: Definition['triggers'][number],
  record: { id: string; kind: string } | null,
  facts: Record<string, unknown>,
  eventId: string,
  needs?: Readonly<Record<string, Need>>,
  why?: (reason: TryReason) => void,
): Promise<EnrollmentRow | null> {
  const db = dbOf(context);
  if (record !== null) {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`workflows.enrol:${row.id}:${record.id}`]);
    const mine = await enrollmentsHere(db, 'e.account_id = $1 AND e.workflow_id = $2 AND e.record_id = $3 AND NOT e.test', [context.tenant.accountId, row.id, record.id], { live: false });
    if (mine.some((e) => e.status === 'active')) {
      why?.('already-active');
      return null;
    }
    if (mine.length && !definition.settings.reentry) {
      why?.('reentry-off');
      return null;
    }
  }
  const actor = facts['actor'];
  const principal = actor !== null && typeof actor === 'object' && 'kind' in actor && 'id' in actor ? { kind: String(actor.kind), id: String(actor.id) } : null;
  return startEnrollment(context, {
    workflow: row,
    version: row.live_version,
    definition,
    record,
    startedBy: { kind: 'trigger', principal, triggerId: trigger.id, eventId, workflowId: null },
    started: withSight(logEntry(context.now(), null, 'started', `Started by the trigger ${triggerWords(trigger)}.`, { input: facts }), needs),
    eventId,
    start: trigger.start ?? null,
    ...(why ? { skipped: why } : {}),
  });
}

export type TryReason = 'options' | 'filter' | 'not-visible' | 'already-active' | 'reentry-off' | 'loop-guard' | 'replayed';

export const TRIGGER_TRIED = 'workflows.trigger.tried';

export function triggerWords(trigger: Definition['triggers'][number]): string {
  const named = (trigger as { name?: unknown }).name;
  if (typeof named === 'string' && named.trim() !== '') return named.trim();
  const words = TRIGGER_BY_KIND.get(trigger.kind)?.description ?? 'of this workflow';
  const main = Object.values(trigger.options).find((value) => typeof value === 'string' && value.trim() !== '' && !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(value));
  return typeof main === 'string' ? `${words}: ${main}` : words;
}

export interface Listener {
  id: string;
  live_version: number;
  definition: unknown;
}

function stepWrites(step: Step, catalogue: readonly AnyTool[]): boolean {
  if (step.kind === 'formatter') return step.writeTo !== undefined;
  const tools = step.kind === 'tool' ? [step.tool] : toolsOfStep(step);
  return tools.some((name) => catalogue.find((t) => t.name === name)?.actionClass !== 'read');
}

async function pinnedOf(db: ClientBase, row: EnrollmentRow): Promise<Pinned> {
  const key = `${row.account_id}/${row.id}`;
  const hit = PINNED.get(key);
  if (hit) return hit;
  const pinned = await readPinned(db, row);
  if (PINNED.size >= PINNED_MOST) PINNED.delete(PINNED.keys().next().value as string);
  PINNED.set(key, pinned);
  return pinned;
}

const PINNED = new Map<string, Pinned>();
const PINNED_MOST = 2_000;

async function readPinned(db: ClientBase, row: EnrollmentRow): Promise<Pinned> {
  const { rows } = await db.query<{ builder: Partial<Pinned> | null; windows: string[] | null; until_timers: string[] | null }>(
    `SELECT v.definition -> 'builder' AS builder,
            ARRAY(SELECT s ->> 'id' FROM jsonb_array_elements(coalesce(v.definition -> 'steps', '[]')) s WHERE s ->> 'id' LIKE '%\\_\\_timer' AND s ? 'until') AS until_timers,
            ARRAY(SELECT s ->> 'id' FROM jsonb_array_elements(coalesce(v.definition -> 'steps', '[]')) s WHERE s ->> 'id' LIKE '%\\_\\_window') AS windows
       FROM engine.enrollment e
       JOIN engine.workflow_version v ON v.account_id = e.account_id AND v.id = e.workflow_version_id
      WHERE e.account_id = $1 AND e.sub_account_id = $2 AND e.id = $3`,
    [row.account_id, row.sub_account_id, row.id],
  );
  const kept = rows[0]?.builder;
  if (kept?.definition) {
    const definition = Definition.parse(kept.definition);
    return { definition, contracts: recordedContracts(kept.contracts ?? null, definition), type: kept.type ?? '', subAccountId: kept.subAccountId ?? null, pins: kept.pins ?? [], windows: rows[0]?.windows ?? [], untilTimers: rows[0]?.until_timers ?? [] };
  }
  const version = await versionOf(db, { account_id: row.account_id, id: row.workflow_id }, row.version);
  const definition = Definition.parse(version?.definition ?? {});
  const { rows: own } = await db.query<{ type: string; sub_account_id: string | null }>('SELECT type, sub_account_id FROM workflows WHERE account_id = $1 AND id = $2', [row.account_id, row.workflow_id]);
  return { definition, contracts: recordedContracts(version?.contracts ?? null, definition), type: own[0]?.type ?? '', subAccountId: own[0]?.sub_account_id ?? row.sub_account_id, pins: version?.pins ?? [] };
}

export async function recordValues(context: ToolContext, recordId: string, trigger: Record<string, unknown>, used: readonly string[] = [], named: readonly string[] = used): Promise<{ record: Record<string, unknown>; values: StepValues; visitorFields: ReadonlySet<string> }> {
  const custom = await customValuesFor(context, used);
  const got = await context.tools.call('contacts.get', { id: recordId });
  const record = got.ok && got.data !== null && typeof got.data === 'object' ? (got.data as Record<string, unknown>) : { id: recordId };
  const fields = (record['fields'] ?? {}) as Record<string, unknown>;
  const country = await contactPhoneCountry(dbOf(context), placeOf(context.tenant), named);
  const values: StepValues = (name, spot) => {
    if (customValueField(name)) return custom(name, spot);
    if (spot !== undefined && contactPhoneField(name) && !name.startsWith('record.fields.')) {
      const stored = name.startsWith('record.') ? (ownKey(record, 'phone') ?? contactMergeValue(record, name)) : contactMergeValue(record, name);
      return typeof stored === 'string' && country !== undefined ? phoneAt(stored, spot, country) : (stored ?? undefined);
    }
    if (name.startsWith('record.fields.')) {
      const stored = ownKey(fields, name.slice('record.fields.'.length));
      return stored !== undefined ? stored : (contactMergeValue(record, name) ?? undefined);
    }
    if (name.startsWith('record.')) {
      const key = name.slice('record.'.length);
      return ownKey(record, key) ?? contactMergeValue(record, name) ?? ownKey(fields, key);
    }
    if (name.startsWith('contact.')) return contactMergeValue(record, name) ?? undefined;
    if (name.startsWith('trigger.')) return name.slice('trigger.'.length).split('.').reduce<unknown>((at, part) => (at !== null && typeof at === 'object' ? ownKey(at as Record<string, unknown>, part) : undefined), trigger);
    return undefined;
  };
  const visitorFields = got.ok ? await visitorFieldsOf(dbOf(context), placeOf(context.tenant), record) : new Set<string>();
  return { record, values, visitorFields };
}

async function stepReads(context: ToolContext, row: EnrollmentRow, definition: Definition, log: readonly LogEntry[], step: Step): Promise<Pick<StepRun, 'record' | 'values' | 'untrusted' | 'facts'> & { reads: boolean }> {
  const facts = factsOf(row);
  const reads = row.record_kind === 'contact' && row.record_id !== null && readsRecord(step);
  const { record, values, visitorFields } =
    reads && row.record_id !== null
      ? await recordValues(context, row.record_id, facts, [], mergeFields(step))
      : { record: { id: row.record_id, kind: row.record_kind }, visitorFields: new Set<string>(), values: valuesOf(row, facts, mergeFields(step).some((name) => name.startsWith('contact.')) ? await stepContact(context, row) : null) };
  record['id'] ??= row.record_id;
  const custom = await customValuesFor(context, mergeFields(step));
  const fromTrigger = untrustedOf(definition);
  const untrusted = (name: string): boolean => {
    if (fromTrigger(name) || visitorMergeField(record, visitorFields, name)) return true;
    if (name === 'steps') return log.some((entry) => entry.visitorData);
    if (!name.startsWith('steps.')) return false;
    const id = name.split('.')[1];
    return log.findLast((entry) => entry.stepId === id)?.visitorData === true;
  };
  const inLink = (name: string, value: unknown): unknown => (value === null || value === undefined || !untrusted(name) ? value : encodeURIComponent(typeof value === 'string' ? value : JSON.stringify(value)));
  const withSteps = (name: string, spot?: MergeSpot): unknown => {
    if (customValueField(name)) return custom(name, spot);
    if (!name.startsWith('steps.')) return spot?.inLink === true ? inLink(name, values(name, spot)) : values(name, spot);
    const [, stepId = '', ...path] = name.split('.');
    const answered = [...log].reverse().find((l) => l.stepId === stepId)?.output;
    const value = path.reduce<unknown>((at, part) => (at !== null && typeof at === 'object' ? ownKey(at as Record<string, unknown>, part) : undefined), answered);
    return spot?.inLink === true ? inLink(name, value) : value;
  };
  return { record, values: withSteps, untrusted, facts, reads };
}

function readsVisitor(step: Step, untrusted: (name: string) => boolean): boolean {
  return mergeFields(step).some(untrusted) || (step.kind === 'update' && step.changes.some((change) => change.op === 'copy' && change.from !== undefined && change.from !== '' && untrusted(`record.${change.from}`)));
}

function valuesOf(row: EnrollmentRow, facts: Record<string, unknown>, contactId: string | null) {
  return (name: string): unknown => {
    if (name === 'record.id') return row.record_id;
    if (name.startsWith('contact.')) return contactId === null ? undefined : (contactMergeValue({ id: contactId }, name) ?? undefined);
    if (name.startsWith('trigger.')) return name.slice('trigger.'.length).split('.').reduce<unknown>((at, part) => (at !== null && typeof at === 'object' ? ownKey(at as Record<string, unknown>, part) : undefined), facts);
    return undefined;
  };
}

const READS_RECORD: ReadonlySet<string> = new Set(['notify', 'task', 'manual-action', 'assign', 'opportunity', 'goal', 'wait', 'update', 'charge', 'send', 'find-create', 'invoice', 'if-else', 'call', 'ai-call', 'log-call']);

const DECIDES: ReadonlySet<string> = new Set(['loop', 'formatter', 'if-else', 'router', 'split', 'ab-test', 'goto']);

const MOST_AT_ONCE = 5_000;

function readsRecord(step: Step): boolean {
  return READS_RECORD.has(step.kind) || (step.kind === 'ai' && !!step.source) || mergeFields(step).some((name) => name.startsWith('record.') || name.startsWith('contact.'));
}


const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function unreachedRecord(run: StepRun, step: Step): Promise<string | null> {
  const { context, deps, row, values } = run;
  const named: { id: string; at: string | null }[] = row.record_id === null ? [] : [{ id: row.record_id, at: null }];
  if (step.kind === 'tool') {
    const tool = deps.catalogue().find((t) => t.name === step.tool);
    for (const one of tool === undefined ? [] : namedIds(tool.input, renderDeep(step.input, values))) {
      if ('record' in one.names && UUID.test(one.id)) named.push({ id: one.id, at: `input.${one.path.join('.')}` });
    }
  }
  if (named.length === 0) return null;
  const found = await findRecords(dbOf(context), { accountId: row.account_id, subAccountId: row.sub_account_id }, [...new Set(named.map((n) => n.id))]);
  for (const one of named) {
    const record = found.get(one.id);
    if (!record || record.deletedAt !== null || canSee(context, record)) continue;
    const which = one.at === null ? 'this Record is not' : `the Record named at ${one.at} is not`;
    return `The publisher's Role reaches only the Records assigned to them, and ${which}, so the step did not run. Assign the Record to them, or have someone whose Role reaches it publish the workflow again.`;
  }
  return null;
}

async function runStep(run: StepRun, step: Step): Promise<Done> {
  const { context, deps, row, pinned, record, values } = run;
  const plain = plainOf(step.next);
  if (step.disabled) return plain('switched-off', 'The step is switched off.');
  if (!DECIDES.has(step.kind) && step.kind !== 'wait') {
    const unreached = await unreachedRecord(run, step);
    if (unreached !== null) {
      const branches = (step as { branches?: unknown[] }).branches;
      return {
        ...plain('skipped', unreached),
        setup: true as const,
        ...(Array.isArray(branches) && branches.length ? { stops: true } : {}),
      };
    }
  }
  try {
    const late = step.kind === 'send' ? await lateSend(run, step) : null;
    if (late !== null) return late;
    const plan = await planOf(run, step);
    if (plan !== null) return await perform(run, step, plan);
    switch (step.kind) {
      case 'copy-contact':
        return plain('skipped', 'Copy Contact must run as the explicit step of a published Account workflow.');
      case 'wait': {
        const seconds = waitSeconds(step);
        if (seconds > 0) {
          const walled = waitsDays(step) && step.for !== undefined && pinned.untilTimers?.includes(timerId(step.id)) === true;
          if (walled && step.for !== undefined) {
            const zone = await windowZone(run);
            const at = daysLater(context.now(), step.for.amount, zone);
            const until = new Date(at).toISOString();
            const words = `Waits ${step.for.amount} ${step.for.amount === 1 ? 'day' : 'days'}, until ${inWords(at, zone)}.`;
            return { ...plain('waiting', words, { output: { until } }), waiting: { kind: 'wait', until, reason: words, requestId: null }, until };
          }
          const at = context.now() + seconds * 1000;
          const until = new Date(at).toISOString();
          const when = inWords(at, await windowZone(run));
          return { ...plain('waiting', `Waits until ${when}.`), waiting: { kind: 'wait', until, reason: `Waiting until ${when}.`, requestId: null } };
        }
        if (waitsInPlace(step)) return await waitFor(run, step);
        const first = step.branches?.[0];
        return { ...plain('done', 'No wait.'), ...(first ? { branch: first.id, next: first.next ?? null } : {}) };
      }
      case 'drip':
        return await drip(run, step);
      case 'approval':
        return await approval(run, step);
      case 'interactive':
        return await interactive(run, step);
      case 'goal':
        return goal(run, step);
      case 'loop':
        return loop(run, step);
      case 'formatter':
        return await formatter(run, step);
      case 'if-else':
        return await ifElse(run, step);
      case 'split':
      case 'ab-test':
        return split(run, step);
      case 'router':
        return router(run, step);
      case 'webhook':
        return await webhook(run, step);
      case 'comment-reply':
        return await commentReply(run, step);
      case 'channel-window':
        return await channelWindow(run, step);
      case 'workflow':
        return await otherWorkflows(run, step, await targetsOf(context, row, step.target));
      case 'goto':
        return { ...plain('done'), next: step.target };
      case 'find-opportunity':
        return await findOpportunity(run, step);
      case 'charge':
        return await chargeStep(run, step);
      case 'call':
        return await callStep(run, step);
      case 'ai-call':
        return await aiCallStep(run, step);
      case 'app-action':
        return await appAction(context, deps, row, step, values);
      case 'phone-menu': {
        const visit = menuVisit(row, pinned.definition);
        if (visit === null) return plain('skipped', 'Only a run a phone menu choice started can send its call on.');
        const lost = await lackedRight(context, deps, { accountId: row.account_id, subAccountId: row.sub_account_id }, step);
        if (lost) return plain('skipped', `The workflow may no longer ${rightWords(lost)}.`);
        const input = { ...visit, option: step.transferTo.option };
        const sent = await context.tools.call('calls.fallback', input);
        return sent.ok ? plain('done', null, { input, output: sent.data }) : plain('skipped', sent.error.message, { input });
      }
      case 'find-create':
        return await findCreate(context, row.record_id, step, values);
      case 'notify': {
        const ids = new Set<string>();
        for (const to of step.to) {
          if (to === 'owner') {
            if (typeof record['ownerId'] === 'string') ids.add(record['ownerId']);
          } else if (to === 'followers') {
            for (const id of Array.isArray(record['followerIds']) ? record['followerIds'] : []) if (typeof id === 'string') ids.add(id);
          } else ids.add(to.userId);
        }
        const db = dbOf(context);
        const place = { subAccountId: row.sub_account_id, accountId: row.account_id };
        const found = row.record_id === null ? undefined : (await findRecords(db, place, [row.record_id])).get(row.record_id);
        const userIds: string[] = [];
        const left: string[] = [];
        for (const id of ids) {
          const user = await userInSubAccount(db, place, id);
          if (!user.ok) left.push(`${user.name || id} is no longer a User of this Sub-account`);
          else if (found && !(await userSeesRecord(db, place, id, found))) left.push(`${user.name} cannot see this Record`);
          else userIds.push(id);
        }
        const why = left.length ? `Not notified: ${left.join('; ')}.` : null;
        if (userIds.length === 0) return plain('skipped', why ?? 'Nobody to notify: the Record has no owner or followers.');
        const shown = new Map<string, { userIds: string[]; title: string; body: string }>();
        for (const id of userIds) {
          const reader = await readerAs(context, { kind: 'user', id }, 'notifications.list');
          const hides = reader === null ? () => true : await mergeFieldsHiddenFrom(reader, row);
          const theirs: StepValues = (name, spot) => (hides(name) ? undefined : values(name, spot));
          const title = render(step.title, theirs);
          const body = render(step.body ?? '', theirs);
          const same = shown.get(JSON.stringify([title, body]));
          if (same) same.userIds.push(id);
          else shown.set(JSON.stringify([title, body]), { userIds: [id], title, body });
        }
        const inputs = [...shown.values()].map((words) => ({ userIds: words.userIds, kind: 'workflow', title: words.title, body: words.body, ...(row.record_id === null ? {} : { recordId: row.record_id }), ...(step.sms === true ? { sms: true } : {}) }));
        const [only] = inputs;
        if (inputs.length === 1 && only) return { ...plain('done', why), input: only, output: await act(context, 'notifications.send', only, step.id) };
        const sent: { userId?: unknown }[] = [];
        for (const input of inputs) {
          const out = await act(context, 'notifications.send', input, `${step.id}.${input.userIds[0] ?? ''}`);
          const list = out !== null && typeof out === 'object' ? (out as { notifications?: unknown }).notifications : undefined;
          if (Array.isArray(list)) for (const n of list as { userId?: unknown }[]) sent.push(n);
        }
        const order = (n: { userId?: unknown }) => userIds.indexOf(typeof n.userId === 'string' ? n.userId : '');
        return { ...plain('done', why), input: inputs, output: { notifications: sent.sort((a, b) => order(a) - order(b)) } };
      }
      case 'ai':
        return await aiStep(run, step);
      case 'code': {
        const inputs = renderDeep(step.inputs, values) as Record<string, unknown>;
        let out: { outputs: Record<string, unknown> | null; error: string | null; printed: string[] };
        try {
          const { run } = await runCodeStep(context, deps, { accountId: row.account_id, subAccountId: pinned.subAccountId }, step, inputs, {
            ...(row.record_id === null ? {} : { record: { id: row.record_id, place: { accountId: row.account_id, subAccountId: row.sub_account_id } } }),
            ...(row.test ? { onlyRecord: row.record_id } : {}),
            ask: (reason) => askPerson(context, row, step, 'send-outside-limit', reason),
          });
          out = { outputs: run.ok ? run.outputs : null, error: run.error, printed: run.printed };
        } catch (error) {
          if (!(error instanceof CodeStepError)) throw error;
          if (error.walletRefused !== null) return walletWait(step, error.message, timedNow());
          out = { outputs: null, error: error.message, printed: [] };
        }
        const branchFor = (id: 'success' | 'failure', at: number) => step.branches?.find((b) => b.id === id) ?? step.branches?.[at];
        if (out.error !== null) {
          const failure = branchFor('failure', 1);
          return { ...plain(failure ? 'branched' : 'failed', out.error), input: inputs, printed: out.printed, ...(failure ? { branch: failure.id, next: failure.next ?? null } : { engineBranch: HELD.on }) };
        }
        const success = branchFor('success', 0);
        return { ...plain(success ? 'branched' : 'done'), input: inputs, output: out.outputs, printed: out.printed, ...(success ? { branch: success.id, next: success.next ?? null } : { engineBranch: HELD.on }) };
      }
      default:
        return plain('skipped', `A ${(step as Step).kind} step does not run here yet; the Enrollment went on.`);
    }
  } catch (error) {
    if (error instanceof WalletRefused && paysWallet(step) && (step.kind !== 'tool' || pinned.windows?.includes(windowId(step.id)) === true)) {
      return walletWait(step, error.message, timedNow());
    }
    if (error instanceof Refused) {
      const branches = (step as { branches?: unknown[] }).branches;
      return { ...plain('skipped', error.message), ...(error.setup ? { setup: true as const } : {}), ...(Array.isArray(branches) && branches.length ? { stops: true } : {}) };
    }
    throw error;
  }
}

async function perform(run: StepRun, step: Step, plan: Plan): Promise<Done> {
  const { context, row, pinned } = run;
  const plain = plainOf(step.next);
  const windowed = step.kind === 'invoice' || (step.kind === 'tool' && SENDING_TOOLS.has(step.tool)) ? pinned.windows?.includes(windowId(step.id)) === true : SENDING_KINDS.has(step.kind) && paysWallet(step);
  const shut = windowed ? await windowWait(run, step) : null;
  if (shut) return shut;
  if ('skip' in plan) return plain('skipped', plan.skip);
  await holdRemovals(context, row, step, plan.removes ?? 0);
  const make = async (caller: Pick<ToolContext, 'tools'>) => {
    const answers: unknown[] = [];
    const calls: { tool: string; input: unknown }[] = [];
    for (const call of plan.calls) {
      const input = call.after ? call.after(answers) : call.input;
      calls.push({ tool: call.tool, input });
      answers.push(await act(caller, call.tool, input, call.key, undefined, call.visitorKeys));
    }
    return { answers, calls };
  };
  const { answers, calls } = row.test ? await context.outside((tools) => make({ tools }), { again: 'kept-answers' }) : await make(context);
  const logged = answers.map((answer, n) => {
    const kept = plan.calls[n]?.kept;
    return kept ? kept(answer) : answer;
  });
  const done = plan.done ? await plan.done(logged) : plain('done', null, { input: oneOrAll(plan.calls.map((c) => c.input)), output: oneOrAll(logged) });
  return row.test ? { ...done, calls } : done;
}

const CHARGE_SETTLE_MS = 3 * 86_400_000;

async function chargeStep(run: StepRun, step: Extract<Step, { kind: 'charge' }>): Promise<Done> {
  const { context, row, values } = run;
  const branch = (id: 'paid' | 'failed' | 'unknown', at: number) => step.branches.find((b) => b.id === id) ?? step.branches[at];
  const replaces = run.check ? waitingAt(run.log, step.id) : -1;
  const ended = (id: 'paid' | 'failed' | 'unknown', at: number, reason: string | null, input: unknown, output: unknown): Done => {
    const taken = branch(id, at);
    return { outcome: 'branched', reason, branch: taken?.id ?? null, input, output, messageId: null, next: taken?.next ?? null, waiting: null, ...(replaces >= 0 ? { replaces } : {}) };
  };
  const settling = (paymentId: string, until: number, input: unknown): Done => {
    const reason = 'Waiting for the payment provider to confirm the charge.';
    const at = new Date(until).toISOString();
    return {
      outcome: 'waiting',
      reason,
      branch: null,
      input,
      output: { paymentId, until: at },
      messageId: null,
      next: step.id,
      waiting: { kind: 'provider', until: at, reason, requestId: null },
      engineBranch: HELD.wait,
      until: at,
      ...(replaces >= 0 ? { replaces } : {}),
    };
  };
  if (run.check) {
    const entry = run.log[replaces];
    const state = entry?.output !== null && typeof entry?.output === 'object' ? (entry.output as Record<string, unknown>) : {};
    const paymentId = typeof state['paymentId'] === 'string' ? state['paymentId'] : null;
    const settled = state['settled'];
    if (paymentId === null) return ended('unknown', 2, 'The provider has not confirmed the charge.', entry?.input ?? null, null);
    if (settled === 'succeeded') return ended('paid', 0, 'The provider confirmed the charge.', entry?.input ?? null, { paymentId, status: 'succeeded' });
    if (settled === 'failed') return ended('failed', 1, typeof state['reason'] === 'string' ? state['reason'] : 'The charge failed.', entry?.input ?? null, { paymentId, status: 'failed' });
    const until = typeof state['until'] === 'string' ? Date.parse(state['until']) : 0;
    if (context.now() >= until) return ended('unknown', 2, 'The provider has not confirmed the charge yet.', entry?.input ?? null, { paymentId, status: 'processing' });
    return settling(paymentId, until, entry?.input ?? null);
  }
  let amount: { amountMicros: number; currency: string };
  if ('field' in step.amount) {
    const held = Number(values(`record.fields.${step.amount.field}`));
    if (!Number.isFinite(held) || held <= 0) return ended('failed', 1, `The field ${step.amount.field} holds no amount to charge.`, null, null);
    amount = { amountMicros: Math.round(held * 1_000_000), currency: step.amount.currency };
  } else amount = { amountMicros: step.amount.amountMicros, currency: step.amount.currency ?? 'USD' };
  const input = { contactId: row.record_id, amount, ...(step.description === undefined ? {} : { description: render(step.description, values) }) };
  const result = await context.tools.call('payments.cards.charge', input, { key: step.id, asOwnAction: true });
  if (result.ok) {
    const paid = result.data as { id?: string; status?: string };
    if (paid.status === 'succeeded') return ended('paid', 0, null, input, result.data);
    if (paid.status === 'failed') return ended('failed', 1, 'The charge failed.', input, result.data);
    if (typeof paid.id === 'string') return { ...settling(paid.id, context.now() + CHARGE_SETTLE_MS, input), output: { paymentId: paid.id, until: new Date(context.now() + CHARGE_SETTLE_MS).toISOString(), payment: result.data } };
    return ended('unknown', 2, 'The provider has not confirmed the charge yet.', input, result.data);
  }
  if (result.error.code === 'invalid_input') {
    const noCard = (result.error.fields ?? []).some((f) => f.path === 'contactId');
    return ended('failed', 1, noCard ? 'The Contact has no saved payment method.' : result.error.message, input, null);
  }
  dataOf(result);
  return ended('failed', 1, result.error.message, input, null);
}

const CALL_OUTCOME_MS = 2 * 3_600_000;

async function callStep(run: StepRun, step: Extract<Step, { kind: 'call' }>): Promise<Done> {
  const { context, row, pinned, record } = run;
  const replaces = run.check ? waitingAt(run.log, step.id) : -1;
  const entry = replaces >= 0 ? run.log[replaces] : undefined;
  const state = entry?.output !== null && typeof entry?.output === 'object' ? (entry.output as Record<string, unknown>) : {};
  const at = replaces >= 0 ? { replaces } : {};
  const taking = (id: string, reason: string | null): Done => {
    const taken = step.branches.find((b) => b.id === id) ?? null;
    return { outcome: taken ? 'branched' : 'done', reason, branch: taken?.id ?? null, input: entry?.input ?? null, output: entry?.output ?? null, messageId: null, next: taken?.next ?? null, waiting: null, ...at };
  };
  const waiting = (input: unknown, output: Record<string, unknown>, until: string): Done => {
    const reason = 'Waiting for the call to be answered or to end.';
    return { outcome: 'waiting', reason, branch: null, input, output: { ...output, until }, messageId: null, next: step.id, waiting: { kind: 'provider', until, reason, requestId: null }, engineBranch: HELD.wait, until, ...at };
  };
  if (typeof state['callId'] === 'string') {
    if (typeof state['result'] === 'string') return taking(state['result'], null);
    const until = typeof state['until'] === 'string' ? state['until'] : new Date(0).toISOString();
    if (context.now() >= Date.parse(until)) return taking('no-answer', 'The call had no answer in time.');
    return waiting(entry?.input ?? null, state, until);
  }
  const user = step.ringFirst === 'owner' ? (typeof record['ownerId'] === 'string' ? record['ownerId'] : null) : step.ringFirst.userId;
  if (user === null) return { ...taking('user-no-answer', 'The Record has no owner to ring first, so nobody was called.'), outcome: 'skipped', branch: null, next: null, stops: true };
  const input = {
    contactId: row.record_id,
    channelAccountId: step.channelAccountId,
    ringFirst: user,
    detectVoicemail: step.detectVoicemail,
    purpose: pinned.type === '' ? 'marketing' : pinned.type,
  };
  const shut = await windowWait(run, step, at);
  if (shut) return shut;
  const output = await act(context, 'calls.start', input, `${step.id}.0`);
  const unsent = notActed(output);
  if (unsent !== null) {
    if (unsent.wallet) return walletWait(step, unsent.reason, timedNow(), at);
    return { outcome: 'skipped', reason: unsent.reason, branch: null, input, output, messageId: null, next: null, waiting: null, stops: true, ...at };
  }
  const callId = (output as { id?: unknown }).id;
  const until = new Date(context.now() + CALL_OUTCOME_MS).toISOString();
  return waiting(input, { callId: typeof callId === 'string' ? callId : null, call: output }, until);
}

async function aiCallStep(run: StepRun, step: Extract<Step, { kind: 'ai-call' }>): Promise<Done> {
  const { context, row, pinned, record } = run;
  const replaces = run.check ? waitingAt(run.log, step.id) : -1;
  const entry = replaces >= 0 ? run.log[replaces] : undefined;
  const state = entry?.output !== null && typeof entry?.output === 'object' ? (entry.output as Record<string, unknown>) : {};
  const at = replaces >= 0 ? { replaces } : {};
  const taking = (id: string, reason: string | null, input: unknown, output: unknown): Done => {
    const taken = step.branches.find((b) => b.id === id) ?? null;
    return { outcome: taken ? 'branched' : 'done', reason, branch: taken?.id ?? null, input, output, messageId: null, next: taken?.next ?? null, waiting: null, ...at };
  };
  if (typeof state['callId'] === 'string') {
    const callId = state['callId'];
    if (typeof state['result'] === 'string') {
      const result = state['result'];
      const read = result === 'answered' ? await context.tools.call('live-ai-agents.calls.outcome', { callId }, { key: `${step.id}.1`, asOwnAction: true }) : null;
      const did = read?.ok ? (read.data as { bookingId: string | null; fieldsUpdated: string[]; summary: string | null; logEntryId: string }) : null;
      const output = { callId, outcome: result, seconds: typeof state['seconds'] === 'number' ? state['seconds'] : 0, bookingId: did?.bookingId ?? null, fieldsUpdated: did?.fieldsUpdated ?? [], summary: did?.summary ?? null, logEntryId: did?.logEntryId ?? null, ...warned(state) };
      return taking(result, null, entry?.input ?? null, output);
    }
    const until = typeof state['until'] === 'string' ? state['until'] : new Date(0).toISOString();
    if (context.now() >= Date.parse(until)) return taking('no-answer', 'The call had not ended in time.', entry?.input ?? null, { callId, outcome: 'no-answer', seconds: 0, bookingId: null, fieldsUpdated: [], summary: null, logEntryId: null, ...warned(state) });
    const reason = 'Waiting for the AI call to end.';
    return { outcome: 'waiting', reason, branch: null, input: entry?.input ?? null, output: state, messageId: null, next: step.id, waiting: { kind: 'provider', until, reason, requestId: null }, engineBranch: HELD.wait, until, ...at };
  }
  const none = (outcome: string) => ({ callId: null, outcome, seconds: 0, bookingId: null, fieldsUpdated: [], summary: null, logEntryId: null });
  if (row.record_kind !== 'contact' || row.record_id === null) return { ...taking('failed', 'An AI call calls a Contact, and this run has none.', null, none('failed')), outcome: 'skipped', stops: true };
  const purpose = pinned.type === '' ? 'marketing' : pinned.type;
  const input = { id: step.agentId, contactIds: [row.record_id], channel: 'call', purpose, ...(step.channelAccountId === undefined ? {} : { channelAccountId: step.channelAccountId }) };
  const shut = await windowShut(context, row, pinned, record);
  if (shut) return taking('outside-hours', shut.reason, input, none('outside-hours'));
  const output = (await act(context, 'live-ai-agents.outbound.start', input, `${step.id}.0`)) as { started?: { callId: string | null }[]; skipped?: { reason: string }[]; warnings?: { warning: string }[] };
  const callId = output.started?.[0]?.callId ?? null;
  if (callId === null) {
    const why = output.skipped?.[0]?.reason ?? 'The agent did not call.';
    if (why.startsWith('wallet-empty')) return walletWait(step, why, timedNow(), at);
    if (why.startsWith('outside-hours')) return taking('outside-hours', why, input, none('outside-hours'));
    return taking('failed', why, input, none('failed'));
  }
  const until = new Date(context.now() + CALL_OUTCOME_MS).toISOString();
  const reason = 'Waiting for the AI call to end.';
  const warnings = (output.warnings ?? []).map((w) => w.warning);
  return { outcome: 'waiting', reason, branch: null, input, output: { callId, until, ...(warnings.length ? { warnings } : {}) }, messageId: null, next: step.id, waiting: { kind: 'provider', until, reason, requestId: null }, engineBranch: HELD.wait, until, ...at };
}

function warned(state: Record<string, unknown>): { warnings?: string[] } {
  const list = Array.isArray(state['warnings']) ? state['warnings'].filter((w): w is string => typeof w === 'string') : [];
  return list.length ? { warnings: list } : {};
}

const APP_ACTION_TIMEOUT_MS = 10_000;
const APP_ACTION_ANSWER_BYTES = 1024 * 1024;

async function appAction(context: ToolContext, deps: WorkflowsDeps, row: EnrollmentRow, step: Extract<Step, { kind: 'app-action' }>, values: (name: string) => unknown): Promise<Done> {
  const ended = (outcome: LogEntry['outcome'], reason: string | null, input: unknown, output: unknown): Done => ({ outcome, reason, branch: null, input, output, messageId: null, next: step.next ?? null, waiting: null });
  const found = await context.tools.call('apps.get', { id: step.appId });
  const app = found.ok ? (found.data as { name: string; status: string; scopes: string[] }) : null;
  const name = app?.name ?? 'The App';
  const failed = (reason: string, input: unknown = null): Done => {
    context.activity.event({
      type: 'workflows.app-action.failed',
      schemaVersion: 1,
      data: {
        appId: step.appId,
        action: step.action,
        attention: {
          key: `workflow-app-action:${step.appId}`,
          kind: 'workflow-app-action-failed',
          title: `${name}'s workflow action failed`,
          detail: `${reason} Steps that call it fail until it works again.`,
          about: { kind: 'app', id: step.appId },
          fix: { label: `Check ${name}`, tool: null, input: null, url: fixPage(context.tenant.subAccountId, 'settings/apps') },
          right: { module: MODULE, action: 'edit' },
        },
      },
    });
    return ended('failed', reason, input, null);
  };
  if (!app || app.status !== 'active') return { ...ended('failed', `${name} is no longer installed here, so its action ${step.action} cannot run.`, null, null), setup: true };
  const db = dbOf(context);
  const { rows } = await db.query<{ actions: { key?: unknown; name?: unknown; url?: unknown; fields?: unknown }[]; signing_secret_id: string | null }>(
    'SELECT actions, signing_secret_id FROM workflow_app_steps WHERE sub_account_id = $1 AND account_id = $2 AND app_id = $3',
    [row.sub_account_id, row.account_id, step.appId],
  );
  const registered = rows[0];
  const action = registered?.actions.find((a) => a.key === step.action);
  if (!registered || !action || typeof action.url !== 'string') return failed(`${name} no longer offers the action ${step.action}.`);
  if (row.record_kind === null) return failed(`${name}'s action acts on a Record, and this run has none.`);
  const module = kindSpec(row.record_kind).module;
  if (!app.scopes.includes(`${module}.view`)) return failed(`${name}'s scopes do not include ${module}.view, so it is sent nothing of this Record.`);
  const allowed = Array.isArray(action.fields) ? action.fields.filter((f): f is string => typeof f === 'string') : [];
  const fields = Object.fromEntries(Object.entries(step.fields).filter(([key]) => allowed.includes(key)).map(([key, value]) => [key, renderDeep(value, values)]));
  const body = JSON.stringify({ action: step.action, recordId: row.record_id, fields });
  const secret = registered.signing_secret_id === null ? null : await secrets.get(db, registered.signing_secret_id, APP_ACTION_SIGNING);
  if (secret === null) return failed(`${name}'s signing secret is missing, so its action cannot be called.`);
  const network = deps.network;
  if (!network) return failed('App actions cannot reach the internet here.');
  const id = context.operationId === null ? uuidv7() : derivedId('workflows.app-action', context.operationId);
  const timestamp = Math.floor(context.now() / 1000).toString();
  const signature = `v1,${createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
  const url = action.url;
  let answer: FetchAnswer;
  try {
    answer = await context.outside(() =>
      reachOut(
        { network, allowHosts: new Set([new URL(url).hostname]), blocked: [], maxResponseBytes: APP_ACTION_ANSWER_BYTES, signal: AbortSignal.timeout(APP_ACTION_TIMEOUT_MS) },
        { url, method: 'POST', headers: [['content-type', 'application/json'], ['webhook-id', id], ['webhook-timestamp', timestamp], ['webhook-signature', signature]], body: Buffer.from(body) },
      ), { again: 'checks-first' },
    );
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return failed(`${name}'s action ${typeof action.name === 'string' ? action.name : step.action} did not answer: ${why}`, { fields });
  }
  const text = Buffer.from(answer.body).toString('utf8');
  let parsed: unknown = text;
  try {
    parsed = text === '' ? null : (JSON.parse(text) as unknown);
  } catch {
  }
  if (answer.status < 200 || answer.status >= 300) return failed(`${name} answered ${answer.status}${typeof parsed === 'string' && parsed !== '' ? `: ${parsed.slice(0, 200)}` : ''}.`, { fields });
  return ended('done', null, { fields }, { status: answer.status, body: parsed });
}

async function findOpportunity(run: StepRun, step: Extract<Step, { kind: 'find-opportunity' }>): Promise<Done> {
  const plain = plainOf(step.next);
  const took = (found: boolean, reason: string | null, extra: Partial<Done>): Done => {
    const branch = step.branches?.find((b) => b.id === (found ? 'found' : 'none')) ?? step.branches?.[found ? 0 : 1];
    if (branch) return { ...plain('branched', reason, extra), branch: branch.id, next: branch.next ?? null };
    return { ...plain('done', reason, extra), ...(step.branches?.length ? { stops: true } : {}) };
  };
  const contactId = await stepContact(run.context, run.row);
  if (contactId === null) return took(false, 'This run has no Contact, so no Opportunity was looked for.', {});
  const input = {
    ...(step.pipelineId === undefined ? {} : { pipelineId: step.pipelineId }),
    ...(step.stageId === undefined ? {} : { stageId: step.stageId }),
    filter: opportunitiesOf(contactId, step.status === 'any' ? undefined : step.status),
    limit: 1,
    count: false,
  };
  const listed = dataOf(await run.context.tools.call('opportunities.list', input)) as { opportunities: FoundOpportunity[] };
  const found = listed.opportunities[0];
  return found ? took(true, null, { input, output: keptOf(found) }) : took(false, 'The Contact has no such Opportunity.', { input });
}

const SEND_WAIT_MS = 10 * 60_000;
const SEND_ANSWER_S = DEFAULT_SEND_TIMEOUT_MS / 1000;
const SEND_SOON_MS = 30_000;

async function sendCheck(context: ToolContext, log: LogEntry[], step: Step): Promise<{ log: LogEntry[]; outcome: LogEntry['outcome']; output: unknown; branch: string }> {
  const at = log.findLastIndex((entry) => entry.stepId === step.id);
  const entry = at >= 0 ? log[at] : undefined;
  if (!entry || entry.outcome !== 'waiting' || entry.messageId === null) return { log, outcome: entry?.outcome ?? 'done', output: null, branch: SEND_BRANCH.on };
  const read = await context.tools.call('conversations.messages.get', { id: entry.messageId });
  const message = read.ok ? (read.data as { status?: string; statusDetail?: string | null; call?: { result?: string } | null }) : null;
  const status = (step.kind === 'voicemail-drop' ? message?.call?.result : message?.status) ?? null;
  const waited = context.now() - new Date(entry.at).getTime();
  const going = status === 'queued' ? await dispatchState(dbOf(context), entry.messageId) : null;
  const unknown = going !== null && (going.state === 'unknown' || (going.state === 'sending' && (going.sendingSeconds ?? 0) >= SEND_ANSWER_S));
  if (status === 'queued' && !unknown && waited < SEND_WAIT_MS) return { log, outcome: 'waiting', output: null, branch: waited < SEND_SOON_MS ? SEND_BRANCH.sending : SEND_BRANCH.later };
  const detail = unknown ? 'Its outcome is unknown: it was handed to the provider, which has not said whether it went; it is looked up, never sent twice.' : (message?.statusDetail ?? null);
  const notSent = step.kind === 'send' ? notSentOf(entry.input, message ?? entry.output) : null;
  const [outcome, reason]: [LogEntry['outcome'], string | null] =
    step.kind === 'comment-reply' && (status === 'failed' || status === 'undelivered')
      ? ['skipped', detail ?? 'The network refused the reply.']
      :
        step.kind === 'voicemail-drop' && status === 'failed'
        ? ['skipped', detail ?? 'The carrier could not leave it.']
      : status === 'failed' || status === 'undelivered'
      ? ['failed', detail ?? `The message ${status === 'failed' ? 'failed' : 'was not delivered'}.`]
      : status !== null && MESSAGE_SKIPS.has(status)
        ? ['skipped', detail ?? `The message was ${status}.`]
        : status === 'queued'
          ? ['done', unknown ? detail : 'Queued: the provider has not taken it yet.']
          : message === null
            ? ['done', 'Handed to the dispatcher; its outcome could not be read.']
            : ['done', null];
  const said: string | null = outcome === 'done' && notSent !== null ? [reason, notSent].filter(Boolean).join(' ') : reason;
  const next = [...log];
  next[at] = { ...entry, at: new Date(context.now()).toISOString(), outcome, reason: said, output: message ?? entry.output };
  return { log: next, outcome, output: message, branch: SEND_BRANCH.on };
}

async function save<T extends Record<string, unknown>>(context: ToolContext, row: EnrollmentRow, log: LogEntry[], next: string | null, waiting: WaitingOn | null, out: T, ended?: string): Promise<T> {
  const db = dbOf(context);
  if (!context.activity.recorded && waiting?.kind !== 'problem') context.activity.keep();
  const current = waiting !== null ? (typeof out['stepId'] === 'string' ? out['stepId'] : next) : next;
  const status = ended !== undefined ? 'ended' : current === null ? 'finished' : 'active';
  const place = [row.sub_account_id, row.account_id, row.id];
  const { rows } = await db.query<{ id: string }>(
    `UPDATE workflow_enrollments e SET log = $4, current_step_id = $5, waiting_on = $6, status = $7,
            ended_at = CASE WHEN $7 <> 'active' THEN now() ELSE e.ended_at END, end_reason = coalesce($8, e.end_reason), row_version = row_version + 1
      WHERE e.sub_account_id = $1 AND e.account_id = $2 AND e.id = $3 AND e.status = 'active' AND e.current_step_id IS NOT DISTINCT FROM $9
     RETURNING e.id`,
    [...place, JSON.stringify(log), status === 'ended' ? null : current, waiting === null ? null : JSON.stringify(waiting), status, ended ?? null, row.current_step_id],
  );
  if (rows[0]) return out;
  const { rows: now } = await db.query<{ log: LogEntry[]; status: string; current_step_id: string | null }>(
    'SELECT log, status, current_step_id FROM workflow_enrollments WHERE sub_account_id = $1 AND account_id = $2 AND id = $3',
    place,
  );
  const theirs = now[0];
  if (!theirs) throw new Error(`the Enrollment ${row.id} went missing while locked`);
  await db.query('UPDATE workflow_enrollments SET log = $4, row_version = row_version + 1 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [...place, JSON.stringify([...log, ...theirs.log.slice(row.log.length)])]);
  const control = out[STEP_CONTROL];
  const skipped = control !== null && typeof control === 'object' && 'skipped' in control ? { skipped: control.skipped } : {};
  const goes = theirs.status === 'active' && theirs.current_step_id !== null ? { goto: theirs.current_step_id } : { end: true as const };
  return { ...out, [STEP_CONTROL]: { ...goes, ...skipped } };
}
