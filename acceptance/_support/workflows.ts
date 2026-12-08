// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { ROLE_ACTIONS } from '../../packages/platform/tools/src/define-tool.ts';
import * as P from '../contracts/platform.ts';
import * as W from '../contracts/workflows.ts';
import type { In, Out, z } from '../contracts/shared.ts';
import { ADMIN, OWNER, call, done, entries, lastEntry, poll, rest, userId, withRole, type RoleSpec } from './steps.ts';

export { W };
export * from './steps.ts';

export type Workflow = Out<typeof W.WorkflowGet>;
export type Enrollment = Out<typeof W.EnrollmentGet>;
export type LogEntry = Enrollment['log'][number];
export type Step = W.Step;
export type Definition = W.DefinitionIn;
export type Trigger = z.input<typeof W.Trigger>;
export type TriggerSpec = Omit<Trigger, 'start'> & { start?: string | null };

export const USER = 'Sam';
export const KIM = 'Kim';
export const LEE = 'Lee';
export const BIRCH_ADMIN_NAME = 'Birch Admin';
export const ACME_OWNER = 'Acme Owner';

export const WORKFLOW_MODULES = [
  'contacts', 'companies', 'opportunities', 'tasks', 'projects', 'custom-objects', 'notes', 'workflows', 'conversations', 'calendars', 'payments',
  'phone', 'email', 'memberships', 'marketing', 'reputation',
] as const;

export function role(set: Record<string, readonly string[]> = {}, extra: Omit<RoleSpec, 'rights'> = {}): RoleSpec {
  const rights: Record<string, readonly string[]> = {};
  for (const m of WORKFLOW_MODULES) rights[m] = ROLE_ACTIONS;
  for (const [m, actions] of Object.entries(set)) rights[m] = actions;
  for (const [m, actions] of Object.entries(rights)) if (actions.length === 0) delete rights[m];
  return { rights, ...extra };
}

export function lacking(module: string, actions: readonly string[]): RoleSpec {
  return role({ [module]: ROLE_ACTIONS.filter((a) => !actions.includes(a)) });
}

export const VIEW_ONLY = role({ workflows: ['view'] });
export const NO_VIEW = role({ workflows: [] });
export const NO_CREATE = lacking('workflows', ['create']);
export const NO_PUBLISH = lacking('workflows', ['publish']);
export const HIDES_BUDGET = role({}, { hiddenFields: ['budget'] });

export async function unchanged(h: Harness, expect: Expect, before: Workflow, what: string, who = USER): Promise<void> {
  const after = await get(h, expect, before.id, who);
  expect.equal(after.revision, before.revision, `${what}: the draft is unchanged`);
  expect.equal(after.liveVersion, before.liveVersion, `${what}: the live version is unchanged`);
}

let keys = 0;
export function key(prefix = 's'): string {
  return `${prefix}${Date.now().toString(36)}${++keys}`;
}

export function chain(triggers: TriggerSpec[], steps: Step[], settings: Definition['settings'] = {}): Definition {
  const linked = steps.map((step, i) => {
    if ('next' in step || 'branches' in step || step.kind === 'goto') return step;
    return { ...step, next: steps[i + 1]?.id ?? null } as Step;
  });
  const first = steps[0]?.id ?? null;
  return { format: W.FORMAT, triggers: triggers.map((t) => ({ ...t, start: t.start === undefined ? first : t.start })), steps: linked, settings };
}

export function trigger(kind: string, options: Record<string, unknown> = {}, extra: Partial<TriggerSpec> = {}): TriggerSpec {
  return { id: key('t'), kind, options, filter: null, ...extra };
}

export function manual(steps: Step[], settings: Definition['settings'] = {}): Definition {
  return chain([], steps, settings);
}

export const sms = (body: string, channelAccountId?: string, id = key('sms')): Step => ({ id, kind: 'send', channel: 'sms', body, ...(channelAccountId ? { channelAccountId } : {}) });
export const email = (subject: string, body: string, from?: string, id = key('email')): Step => ({ id, kind: 'send', channel: 'email', subject, body, ...(from ? { from } : {}) });
export const addTag = (tag: string, id = key('tag')): Step => ({ id, kind: 'tags', action: 'add', tags: [tag] });
export const removeTag = (tag: string, id = key('tag')): Step => ({ id, kind: 'tags', action: 'remove', tags: [tag] });
export const wait = (amount: number, unit: 'seconds' | 'minutes' | 'hours' | 'days' = 'seconds', id = key('wait')): Step => ({ id, kind: 'wait', for: { amount, unit } });
export const setField = (field: string, value: unknown, id = key('upd')): Step => ({ id, kind: 'update', changes: [{ field, op: 'set', value }] });
export const note = (body: string, id = key('note')): Step => ({ id, kind: 'note', body });

export interface As {
  who?: string;
  subAccount?: string | null;
  d?: Driver;
}

function driverOf(h: Harness, as: As = {}): Driver {
  return as.d ?? rest(h, as.who ?? USER, as.subAccount === undefined ? 'Acme' : as.subAccount);
}

export async function draft(h: Harness, expect: Expect, name: string, definition?: Definition, as: As & { type?: string } = {}): Promise<Workflow> {
  const input: In<typeof W.WorkflowCreate> = { name, type: as.type ?? 'marketing', ...(definition ? { from: definition } : {}) };
  return done(expect, driverOf(h, as), W.WorkflowCreate, input, `creating the workflow '${name}'`);
}

export async function get(h: Harness, expect: Expect, id: string, who = USER, subAccount: string | null = 'Acme'): Promise<Workflow> {
  return done(expect, rest(h, who, subAccount), W.WorkflowGet, { id }, 'reading the workflow');
}

export async function save(h: Harness, expect: Expect, id: string, definition: Definition, as: As = {}): Promise<Workflow> {
  return done(expect, driverOf(h, as), W.WorkflowUpdate, { id, definition }, 'saving the draft');
}

export async function publish(h: Harness, expect: Expect, id: string, as: As = {}): Promise<Out<typeof W.WorkflowPublish>> {
  return done(expect, driverOf(h, as), W.WorkflowPublish, { id }, 'publishing the workflow');
}

export async function live(h: Harness, expect: Expect, name: string, definition: Definition, as: As & { type?: string } = {}): Promise<Workflow> {
  const made = await draft(h, expect, name, definition, as);
  return (await publish(h, expect, made.id, as)).workflow;
}

export async function enrol(h: Harness, expect: Expect, workflowId: string, recordId: string, as: As = {}): Promise<Out<typeof W.Enrol>['enrollments'][number]> {
  const result = await done(expect, driverOf(h, as), W.Enrol, { workflowId, recordIds: [recordId] }, 'enrolling the Record');
  const enrollment = result.enrollments[0];
  if (!enrollment) throw new Error(`enrolling ${recordId} made no Enrollment: ${JSON.stringify(result.skipped)}`);
  return enrollment;
}

export async function enrollmentsOf(h: Harness, expect: Expect, workflowId: string, recordId: string, who = USER, subAccount: string | null = 'Acme') {
  const list = await done(expect, rest(h, who, subAccount), W.EnrollmentList, { workflowId, recordId, limit: 200 }, 'listing Enrollments');
  return list.enrollments.filter((e) => !e.test);
}

export async function enrolled(h: Harness, expect: Expect, workflowId: string, recordId: string, what: string, who = USER, ms = 30_000) {
  return poll(async () => (await enrollmentsOf(h, expect, workflowId, recordId, who))[0] ?? null, what, ms);
}

export async function notEnrolled(h: Harness, expect: Expect, workflowId: string, recordId: string, what: string, who = USER, ms = 5_000): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
  expect.equal((await enrollmentsOf(h, expect, workflowId, recordId, who)).length, 0, `${what}: the Record is not enrolled`);
}

export async function enrollment(h: Harness, expect: Expect, id: string, who = USER, subAccount: string | null = 'Acme'): Promise<Enrollment> {
  return done(expect, rest(h, who, subAccount), W.EnrollmentGet, { id }, 'reading the Enrollment');
}

export const rests = (e: Enrollment): boolean => e.status !== 'active' || e.waitingOn !== null;

export async function settle(h: Harness, expect: Expect, id: string, until: (e: Enrollment) => boolean = rests, what = 'the Enrollment to rest', who = USER, ms = 30_000): Promise<Enrollment> {
  return poll(async () => {
    const e = await enrollment(h, expect, id, who);
    return until(e) ? e : null;
  }, what, ms);
}

export async function run(h: Harness, expect: Expect, workflowId: string, recordId: string, as: As = {}, until: (e: Enrollment) => boolean = rests): Promise<Enrollment> {
  const started = await enrol(h, expect, workflowId, recordId, as);
  return settle(h, expect, started.id, until);
}

export function logOf(e: Enrollment, stepId: string): LogEntry | undefined {
  return e.log.filter((entry) => entry.stepId === stepId).at(-1);
}

export function stepLog(expect: Expect, e: Enrollment, stepId: string, what: string): LogEntry {
  const entry = logOf(e, stepId);
  expect.ok(entry, `${what}: the log has an entry for step ${stepId}, got ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome]))}`);
  return entry as LogEntry;
}

export function skipped(expect: Expect, e: Enrollment, stepId: string, words: readonly string[], what: string): LogEntry {
  const entry = stepLog(expect, e, stepId, what);
  expect.equal(entry.outcome, 'skipped', `${what}: the step is skipped`);
  for (const word of words) expect.ok((entry.reason ?? '').toLowerCase().includes(word.toLowerCase()), `${what}: the skip reason mentions "${word}", got ${entry.reason}`);
  return entry;
}

export function stuck(expect: Expect, e: Enrollment, stepId: string, words: readonly string[], what: string): void {
  expect.equal(e.status, 'active', `${what}: the Enrollment is still active`);
  expect.equal(e.waitingOn?.kind, 'problem', `${what}: it waits on a problem, got ${JSON.stringify(e.waitingOn)}`);
  expect.equal(e.currentStepId, stepId, `${what}: it waits at step ${stepId}`);
  for (const word of words) expect.ok((e.waitingOn?.reason ?? '').toLowerCase().includes(word.toLowerCase()), `${what}: the problem mentions "${word}", got ${e.waitingOn?.reason}`);
}

export function branchOf(expect: Expect, e: Enrollment, stepId: string, what: string): string | null {
  return stepLog(expect, e, stepId, what).branch;
}

export function outputOf(expect: Expect, e: Enrollment, stepId: string, what: string): Record<string, unknown> {
  const out = stepLog(expect, e, stepId, what).output;
  expect.ok(out !== null && typeof out === 'object', `${what}: step ${stepId} has an output, got ${JSON.stringify(out)}`);
  return out as Record<string, unknown>;
}

export async function problems(h: Harness, expect: Expect, workflowId: string, who = ADMIN): Promise<Out<typeof W.ProblemList>['problems']> {
  return (await done(expect, rest(h, who), W.ProblemList, { workflowId }, 'listing workflow problems')).problems;
}

export async function loggedByWorkflow(h: Harness, expect: Expect, recordId: string, workflowId: string, publisher: string | null, what: string, kind = 'workflow'): Promise<void> {
  const last = await lastEntry(h, recordId);
  expect.equal({ kind: last.principalKind, id: last.principalId }, { kind, id: workflowId }, `${what}: the Activity log names the workflow`);
  if (publisher !== null) expect.equal(last.onBehalfOf, userId(h, publisher), `${what}: the Activity log names ${publisher} as its publisher`);
}

export async function workflowEntries(h: Harness, recordId: string, workflowId: string) {
  return (await entries(h, recordId)).filter((e) => e.principalKind.startsWith('workflow') && e.principalId === workflowId);
}

export async function loggedByAssistant(h: Harness, expect: Expect, recordId: string, grantId: string, who: string, what: string): Promise<void> {
  const last = await lastEntry(h, recordId);
  expect.equal({ kind: last.principalKind, id: last.principalId, onBehalfOf: last.onBehalfOf }, { kind: 'connected-assistant', id: grantId, onBehalfOf: userId(h, who) }, `${what}: the Activity log names the assistant and its User`);
}

export const AWAY_TOOLS = ['users.remove', 'users.restore'] as const;

export async function away<T>(h: Harness, who: string, fn: () => Promise<T>): Promise<T> {
  const d = rest(h, OWNER, null);
  const removed = await call(d, P.UsersRemove, { userId: userId(h, who) });
  if (!removed.ok) throw new Error(`removing ${who}: ${JSON.stringify(removed.error)}`);
  try {
    return await fn();
  } finally {
    await call(d, P.UsersRestore, { userId: userId(h, who) });
  }
}

export { withRole };

export const DRAFT_TOOLS = ['workflows.create', 'workflows.get', 'workflows.update'] as const;
export const LIVE_TOOLS = [...DRAFT_TOOLS, 'workflows.publish'] as const;
export const RUN_TOOLS = [...LIVE_TOOLS, 'workflows.enrol', 'workflows.enrollments.list', 'workflows.enrollments.get'] as const;
export const CAST_TOOLS = ['contacts.create', 'contacts.get'] as const;

export const NO_RESTART =
  'needs the workers killed, restarted or redeployed while a step runs, which the local harness cannot do; the engine\'s crash runs go to a large test machine';

export async function refusedUnchanged(h: Harness, expect: Expect, outcome: Outcome, code: string, before: Workflow, what: string): Promise<void> {
  expect.refused(outcome, code, what);
  await unchanged(h, expect, before, what);
}

export { call };
