// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { fakeOf } from '../_support/fakes-workflows.ts';
import {
  ADMIN, C, KIM, R, USER, VIEW_ONLY, W, call, done, draft, enrol, field, getContact, key, live, manual, rest, settle, unchanged, withRole, type Contact, type Definition, type Enrollment, type Step, type Workflow,
} from '../_support/workflows.ts';
import * as P from '../contracts/platform.ts';

export async function numberFields(h: Harness, expect: Expect): Promise<void> {
  for (const name of ['Budget', 'Extras', 'Total', 'Annual budget']) await field(h, expect, name);
}

export async function valuesOf(h: Harness, expect: Expect, id: string, who = USER): Promise<Record<string, unknown>> {
  return (await getContact(expect, rest(h, who), id)).fields;
}

export async function contactOf(h: Harness, expect: Expect, id: string, who = USER): Promise<Contact> {
  return getContact(expect, rest(h, who), id);
}

export async function tagsOf(h: Harness, expect: Expect, id: string): Promise<string[]> {
  return (await contactOf(h, expect, id)).tags.map((t) => t.name.toLowerCase());
}

export async function viewOnlyAdds(h: Harness, expect: Expect, name: string, step: Step): Promise<void> {
  const before = await draft(h, expect, name, manual([]));
  await withRole(h, KIM, VIEW_ONLY, async () => {
    for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) {
      const outcome = await call(d, W.WorkflowUpdate, { id: before.id, patch: { steps: [step] } });
      expect.refused(outcome, 'forbidden', `adding a ${step.kind} step over ${d.surface}`);
    }
  });
  await unchanged(h, expect, before, 'after the refused edits');
}

export async function refusedSave(h: Harness, expect: Expect, name: string, definition: Definition, path: string, what: string): Promise<Outcome> {
  const before = await draft(h, expect, name, manual([]));
  const outcome = await call(rest(h, USER), W.WorkflowUpdate, { id: before.id, definition });
  expect.refused(outcome, 'invalid_input', what);
  if (!outcome.ok) {
    const paths = (outcome.error.fields ?? []).map((f) => f.path);
    expect.ok(paths.some((p) => p === path || p.startsWith(`${path}.`)), `${what}: expected a problem at ${path}, got ${JSON.stringify(outcome.error)}`);
  }
  await unchanged(h, expect, before, what);
  return outcome;
}

export async function refusedPublish(h: Harness, expect: Expect, wf: Workflow, stepId: string, what: string, words: readonly string[] = []): Promise<void> {
  const outcome = await call(rest(h, USER), W.WorkflowPublish, { id: wf.id });
  expect.refused(outcome, 'invalid_input', what);
  if (!outcome.ok) {
    const text = `${outcome.error.message} ${JSON.stringify(outcome.error.fields ?? [])}`.toLowerCase();
    const paths = (outcome.error.fields ?? []).map((f) => f.path);
    expect.ok(paths.some((p) => p === `steps.${stepId}` || p.startsWith(`steps.${stepId}.`)), `${what}: the refusal names step ${stepId}, got ${JSON.stringify(outcome.error)}`);
    for (const word of words) expect.ok(text.includes(word.toLowerCase()), `${what}: the refusal mentions "${word}", got ${text}`);
  }
  const after = await done(expect, rest(h, USER), W.WorkflowGet, { id: wf.id }, 'reading the draft');
  expect.equal(after.liveVersion, null, `${what}: no version is made`);
}

export function modelAnswers(h: Harness, answers: Parameters<ReturnType<typeof fakeOf<'ai'>>['answer']>[0]): void {
  fakeOf(h, 'ai').answer(answers);
}

export const decided = (branch: string, reason: string) => ({ text: JSON.stringify({ branch, reason }) });
export const extracted = (values: Record<string, unknown>) => ({ text: JSON.stringify(values) });

export function modelCallsSince(h: Harness, mark: number) {
  return fakeOf(h, 'ai').calls.slice(mark);
}

export async function usageText(h: Harness, expect: Expect): Promise<string> {
  const outcome = await rest(h, ADMIN).call('wallet.usage.list', { limit: 200 });
  return JSON.stringify(expect.done(outcome, 'reading Acme\'s usage')).toLowerCase();
}

export async function usage(h: Harness, expect: Expect): Promise<{ item: string; outcome: string; opId: string }[]> {
  const outcome = await rest(h, ADMIN).call('wallet.usage.list', { limit: 200 });
  const data = expect.done<{ usage: { item: string; outcome: string; opId: string }[] }>(outcome, "reading Acme's usage");
  return data.usage;
}

export async function approvalsText(h: Harness, expect: Expect, who = ADMIN): Promise<string> {
  return JSON.stringify(expect.done(await rest(h, who).call('approvals.list', {}), 'listing approvals')).toLowerCase();
}

export const AGENT_RUN_TOOLS = ['send-limits.set', 'workflows.create', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.get', 'ai.generate', 'approvals.list'] as const;

export async function sendLimitOn<T>(h: Harness, expect: Expect, fn: () => Promise<T>): Promise<T> {
  await done(expect, rest(h, ADMIN), P.SendLimitSet, { limit: 'on' }, "turning Acme's Send limit on");
  try {
    return await fn();
  } finally {
    await done(expect, rest(h, ADMIN), P.SendLimitSet, { limit: 'off' }, "turning Acme's Send limit off again");
  }
}

export async function agentRun(h: Harness, expect: Expect, contactId: string, tools: string[], answers: Parameters<typeof modelAnswers>[1], extra: Record<string, unknown> = {}): Promise<{ e: Enrollment; stepId: string }> {
  const stepId = key('agent');
  const step = {
    id: stepId,
    kind: 'ai',
    task: 'agent',
    prompt: 'Help the Contact with what they asked in their latest message.',
    agent: { tools, mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 10, ...extra },
    branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
  } as Step;
  h.fakes.ai.script([]);
  modelAnswers(h, answers);
  const wf = await live(h, expect, `Agent ${stepId}`, manual([step]));
  const started = await enrol(h, expect, wf.id, contactId);
  const e = await settle(h, expect, started.id, (x) => x.waitingOn?.kind === 'approval' || x.status !== 'active', 'the run to finish or wait for a person');
  return { e, stepId };
}

export function aiToolCalls(e: Enrollment, stepId: string): { tool: string; ok: boolean; error: { code: string; message: string } | null; approvalId: string | null }[] {
  const entry = e.log.filter((l) => l.stepId === stepId).at(-1);
  return ((entry?.output as { toolCalls?: { tool: string; ok: boolean; error: { code: string; message: string } | null; approvalId: string | null }[] } | null)?.toolCalls ?? []);
}

export { C, R };
