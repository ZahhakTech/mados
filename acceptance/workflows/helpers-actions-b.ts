// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import {
  ADMIN,
  R,
  W,
  approvalOf,
  approve,
  call,
  done,
  enrol,
  entries,
  poll,
  rest,
  settle,
  type Definition,
  type Enrollment,
  type Workflow,
} from '../_support/workflows.ts';

export async function runAs(h: Harness, expect: Expect, workflowId: string, recordId: string, who: string, until?: (e: Enrollment) => boolean): Promise<Enrollment> {
  const started = await enrol(h, expect, workflowId, recordId, { who });
  return settle(h, expect, started.id, until, 'the Enrollment to rest', who);
}

export function ends(ids: readonly string[], next: Record<string, string> = {}): { id: string; next: string | null }[] {
  return ids.map((id) => ({ id, next: next[id] ?? null }));
}

export async function workflowEntry(h: Harness, recordIds: readonly string[], workflowId: string) {
  const all = await entries(h, recordIds);
  return all.filter((e) => e.principalKind.startsWith('workflow') && e.principalId === workflowId).at(-1) ?? null;
}

export async function undoWorkflowEntry(h: Harness, expect: Expect, recordIds: readonly string[], workflowId: string, what: string, who = ADMIN): Promise<Outcome> {
  const entry = await workflowEntry(h, recordIds, workflowId);
  expect.ok(entry, `${what}: the workflow left an Activity log entry`);
  return call(rest(h, who), R.ActivityUndo, { entryId: entry?.id ?? '' });
}

export async function notesOn(h: Harness, expect: Expect, recordId: string, who = 'Sam') {
  const out = await done(expect, rest(h, who), R.TimelineList, { recordId, types: ['note'], limit: 100 }, 'reading the timeline');
  return out.entries.filter((e) => e.type === 'note');
}

export async function noteWith(h: Harness, expect: Expect, recordId: string, text: string, what: string) {
  return poll(async () => (await notesOn(h, expect, recordId)).find((n) => n.summary.includes(text)) ?? null, what, 30_000);
}

export async function hookUrl(h: Harness, expect: Expect, workflowId: string, triggerId: string, who = 'Sam'): Promise<string> {
  const wf = await done(expect, rest(h, who), W.WorkflowGet, { id: workflowId }, 'reading the workflow');
  const url = wf.inboundWebhooks.find((x) => x.triggerId === triggerId)?.url;
  expect.ok(url, 'the inbound webhook trigger has an address');
  return url ?? '';
}

export async function postHook(h: Harness, url: string, payload: unknown, secret?: string): Promise<Response> {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (secret) headers[W.SIGNATURE_HEADER] = createHmac('sha256', secret).update(body).digest('hex');
  return h.fetch(url, { method: 'POST', headers, body });
}

export async function assistantLive(
  h: Harness,
  expect: Expect,
  name: string,
  definition: Definition,
  options: { sponsor?: string; spendingLeftMicros?: number } = {},
): Promise<{ workflow: Workflow; assistant: Driver; grantId: string }> {
  const session = h.assistant(options.sponsor ?? 'Sam', {
    subAccount: 'Acme',
    ...(options.spendingLeftMicros === undefined ? {} : { spendingLeftMicros: options.spendingLeftMicros }),
  });
  const assistant = session.driver('mcp');
  const made = await done(expect, assistant, W.WorkflowCreate, { name, type: 'marketing', from: definition }, `the assistant drafts '${name}'`);
  const approvalId = approvalOf(expect, await call(assistant, W.WorkflowPublish, { id: made.id }), 'the assistant publishes, which waits for a person');
  await approve(h, expect, approvalId);
  const published = expect.done<{ workflow: Workflow }>(await call(assistant, W.WorkflowPublish, { id: made.id }, { approvalId }), 'the approved publish');
  return { workflow: published.workflow, assistant, grantId: session.grant.id };
}

export function waitsForApproval(e: Enrollment): boolean {
  return e.status === 'active' && e.waitingOn?.kind === 'approval';
}

export const ASSISTANT_TOOLS = ['workflows.create', 'workflows.publish', 'approvals.decide'] as const;
