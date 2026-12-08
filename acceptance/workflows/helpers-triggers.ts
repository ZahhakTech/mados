// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import {
  USER,
  VIEW_ONLY,
  W,
  addTag,
  call,
  chain,
  done,
  draft,
  enrollment,
  forbidden,
  get,
  key,
  live,
  refused,
  rest,
  unchanged,
  withRole,
  type As,
  type Enrollment,
  type Step,
  type TriggerSpec,
  type Workflow,
} from '../_support/workflows.ts';

export { W };

export const LISTEN_TOOLS = ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.enrollments.list', 'workflows.enrollments.get'] as const;

export async function listening(h: Harness, expect: Expect, name: string, spec: TriggerSpec, steps?: Step[], as: As = {}): Promise<Workflow> {
  return live(h, expect, name, chain([spec], steps ?? [addTag(`entered ${key('m')}`)]), as);
}

export async function viewOnlyAddsTrigger(h: Harness, expect: Expect, name: string, spec: TriggerSpec): Promise<void> {
  const step = addTag(`entered ${key('m')}`);
  const wf = await draft(h, expect, name, chain([], [step]));
  await withRole(h, USER, VIEW_ONLY, async () => {
    const outcome = await call(rest(h, USER), W.WorkflowUpdate, { id: wf.id, patch: { triggers: [{ filter: null, ...spec, start: step.id }] } });
    forbidden(expect, outcome, 'a Role without edit in Workflows adds a trigger');
  });
  await unchanged(h, expect, wf, 'after the refused trigger');
}

export async function refusedTrigger(h: Harness, expect: Expect, name: string, spec: TriggerSpec, path = 'definition.triggers.0'): Promise<string> {
  const wf = await draft(h, expect, name, chain([], [addTag(`entered ${key('m')}`)]));
  const outcome = await call(rest(h, USER), W.WorkflowUpdate, { id: wf.id, definition: chain([spec], [addTag(`entered ${key('m')}`)]) });
  const text = refused(expect, outcome, 'invalid_input', `saving the trigger ${spec.kind}`, path);
  await unchanged(h, expect, wf, 'after the refused trigger');
  return text;
}

export async function publishRefusedAfter(h: Harness, expect: Expect, name: string, spec: TriggerSpec, remove: () => Promise<void>): Promise<string> {
  const wf = await draft(h, expect, name, chain([spec], [addTag(`entered ${key('m')}`)]));
  await remove();
  const outcome = await call(rest(h, USER), W.WorkflowPublish, { id: wf.id });
  const text = refused(expect, outcome, 'invalid_input', 'publishing with a trigger filter on something deleted', `triggers.${spec.id}`);
  const after = await get(h, expect, wf.id);
  expect.equal(after.liveVersion, null, 'no version is made');
  return text;
}

export function triggerEntry(expect: Expect, e: Enrollment, what: string): Enrollment['log'][number] {
  const entry = e.log.find((l) => l.stepId === null);
  expect.ok(entry, `${what}: the log has the trigger's entry, got ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome]))}`);
  return entry as Enrollment['log'][number];
}

export async function triggerText(h: Harness, expect: Expect, enrollmentId: string, what: string): Promise<string> {
  const e = await enrollment(h, expect, enrollmentId);
  const entry = triggerEntry(expect, e, what);
  return JSON.stringify({ entry, startedBy: e.startedBy }).toLowerCase();
}

export async function handed(h: Harness, expect: Expect, enrollmentId: string, values: readonly string[], what: string): Promise<void> {
  const text = await triggerText(h, expect, enrollmentId, what);
  for (const value of values) expect.ok(text.includes(value.toLowerCase()), `${what}: the trigger hands its steps "${value}", got ${text.slice(0, 500)}`);
}

export async function allEnrollments(h: Harness, expect: Expect, workflowId: string, who = USER, subAccount: string | null = 'Acme') {
  return (await done(expect, rest(h, who, subAccount), W.EnrollmentList, { workflowId, limit: 200 }, 'listing the workflow\'s Enrollments')).enrollments.filter((e) => !e.test);
}

export function quiet(ms = 5_000): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { key };
