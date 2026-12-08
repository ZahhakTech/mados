// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import { P, connect, waits } from '../_support/platform.ts';
import { ADMIN, USER, W, approve, call, done, type Definition, type Workflow } from '../_support/workflows.ts';

export const LIMITED_TOOLS = ['grants.create', 'workflows.create', 'workflows.publish', 'approvals.list', 'approvals.decide'] as const;

export async function limitedLive(h: Harness, expect: Expect, name: string, definition: Definition, type = 'informational:account'): Promise<{ workflow: Workflow; assistant: Driver; grantId: string }> {
  const { grant, driver } = await connect(h, expect, USER, { access: 'full', sendLimit: 'on' });
  const made = await done(expect, driver, W.WorkflowCreate, { name, type, from: definition }, `the assistant drafts '${name}'`);
  const first = await call(driver, W.WorkflowPublish, { id: made.id });
  if (first.ok) return { workflow: (first.data as { workflow: Workflow }).workflow, assistant: driver, grantId: grant.id };
  const approvalId = waits(expect, first, 'the assistant publishes, which waits for a person');
  await approve(h, expect, approvalId, ADMIN);
  const published = expect.done<{ workflow: Workflow }>(await call(driver, W.WorkflowPublish, { id: made.id }, { approvalId }), 'the approved publish');
  return { workflow: published.workflow, assistant: driver, grantId: grant.id };
}

export async function waitingAbout(h: Harness, expect: Expect, words: readonly string[]): Promise<string[]> {
  const listed = await done(expect, h.as(ADMIN, { subAccount: 'Acme' }).driver('rest'), P.ApprovalList, { status: 'waiting' }, 'reading the Approvals list');
  return listed.approvals.filter((a) => words.every((w) => JSON.stringify(a).toLowerCase().includes(w.toLowerCase()))).map((a) => a.id);
}
