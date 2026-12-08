// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { publishWorkflowVersion } from '@mados/engine';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { ADMIN, bootInjection, ok, pause, person, rest as restOf, tag, until, type Driver, type Harness } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string): Driver => restOf(h, who);
type Step = Record<string, unknown> & { id: string };

function manual(steps: Step[]): Record<string, unknown> {
  const linked = steps.map((s, i) => ('branches' in s || 'next' in s ? s : { ...s, next: steps[i + 1]?.id ?? null }));
  return { format: 1, triggers: [], steps: linked, settings: {} };
}

function agentStep(tools: string[]): Step {
  return {
    id: `ai${tag()}`,
    kind: 'ai',
    task: 'agent',
    prompt: 'Do nothing.',
    agent: { tools, mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 5 },
    branches: [
      { id: 'success', next: null },
      { id: 'failure', next: null },
    ],
  };
}

async function liveWorkflow(steps: Step[]): Promise<string> {
  const made = ok<{ id: string }>(await rest(ADMIN).call('workflows.create', { name: `Published by AI ${tag()}`, type: 'informational:account', from: manual(steps) }), 'creating a workflow');
  ok(await rest(ADMIN).call('workflows.publish', { id: made.id }), 'publishing it');
  return made.id;
}

interface VersionRow {
  account_id: string;
  sub_account_id: string | null;
  definition: { steps: { id: string; kind: string; agent?: unknown }[] };
  publisher_role: Record<string, unknown>;
  publisher_user_id: string | null;
}

async function liveRow(workflowId: string): Promise<VersionRow> {
  const { rows } = await h.pools.admin.query<VersionRow>(
    'SELECT account_id, sub_account_id, definition, publisher_role, publisher_user_id FROM engine.workflow_version WHERE workflow_id = $1 AND retired_at IS NULL ORDER BY version DESC LIMIT 1',
    [workflowId],
  );
  if (!rows[0]) throw new Error('no live version');
  return rows[0];
}

async function republish(workflowId: string, as: { grant?: { kind: 'workflow-ai-step'; id: string }; userId?: string; role?: Record<string, unknown>; definition?: unknown }): Promise<void> {
  const row = await liveRow(workflowId);
  const role = Object.fromEntries(Object.entries(row.publisher_role).filter(([key]) => key !== 'grant'));
  await publishWorkflowVersion(h.pools.migrator, {
    accountId: row.account_id,
    subAccountId: row.sub_account_id,
    workflowId,
    definition: (as.definition ?? row.definition) as never,
    publisherRole: (as.role ?? role) as never,
    publisherUserId: as.userId ?? row.publisher_user_id,
    ...(as.grant ? { publisherGrant: as.grant } : {}),
  });
  await pause(1_200);
}

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

async function runOn(workflowId: string, recordId: string): Promise<Enrollment> {
  const started = ok<{ enrollments: { id: string }[] }>(await rest(ADMIN).call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const id = started.enrollments[0]?.id ?? '';
  return until(async () => {
    await h.engine?.settle();
    const e = ok<Enrollment>(await rest(ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    return e.status !== 'active' || e.waitingOn !== null ? e : null;
  }, 'the Enrollment to rest', 30_000);
}

async function tagsOf(id: string): Promise<string[]> {
  return ok<{ tags: { name: string }[] }>(await rest(ADMIN).call('contacts.get', { id }), 'reading the Contact').tags.map((t) => t.name);
}

async function withAiStep(tools: string[]): Promise<{ a: string; principal: string }> {
  const a = await liveWorkflow([agentStep(tools)]);
  const step = (await liveRow(a)).definition.steps.find((s) => s.agent !== undefined);
  if (!step) throw new Error('no agent step in the live version');
  return { a, principal: `${a}/${step.id}` };
}

describe('a workflow a workflow AI step published', () => {
  it("regression: a workflow published by a workflow AI step refuses even the steps the step's Grant covers", async () => {
    const ada = await person(h, 'Ada');
    const { principal } = await withAiStep(['records.tags.add']);
    const label = `t${tag()}`.toLowerCase();
    const b = await liveWorkflow([{ id: `tg${tag()}`, kind: 'tags', action: 'add', tags: [label] }]);
    await republish(b, { grant: { kind: 'workflow-ai-step', id: principal } });
    const e = await runOn(b, ada.id);
    expect(await tagsOf(ada.id), JSON.stringify(e.log)).toContain(label);
  }, 3 * 60_000);

  it("holds: a step the AI step's Grant does not cover is refused, naming the tool", async () => {
    const ada = await person(h, 'Ada');
    const { principal } = await withAiStep(['records.tags.add']);
    const b = await liveWorkflow([{ id: `nt${tag()}`, kind: 'note', body: 'A note' }]);
    await republish(b, { grant: { kind: 'workflow-ai-step', id: principal } });
    const e = await runOn(b, ada.id);
    expect(e.log.some((l) => /records\.notes\.create/.test(l.reason ?? '')), JSON.stringify(e.log)).toBe(true);
  }, 3 * 60_000);

  it('holds: its steps run no more once the AI step is gone from its workflow', async () => {
    const ada = await person(h, 'Ada');
    const { a, principal } = await withAiStep(['records.tags.add']);
    const label = `g${tag()}`.toLowerCase();
    const b = await liveWorkflow([{ id: `tg${tag()}`, kind: 'tags', action: 'add', tags: [label] }]);
    await republish(b, { grant: { kind: 'workflow-ai-step', id: principal } });
    await republish(a, { definition: (await liveRow(b)).definition });
    await runOn(b, ada.id);
    expect(await tagsOf(ada.id)).not.toContain(label);
  }, 3 * 60_000);

  it("regression: once another User publishes the AI step's workflow again, the workflow it published still runs its steps on the old sponsor", async () => {
    const ada = await person(h, 'Ada');
    const { a, principal } = await withAiStep(['records.tags.add']);
    const label = `o${tag()}`.toLowerCase();
    const b = await liveWorkflow([{ id: `tg${tag()}`, kind: 'tags', action: 'add', tags: [label] }]);
    await republish(b, { grant: { kind: 'workflow-ai-step', id: principal } });
    await republish(a, { userId: h.world.user('Owner of Harbor').id, role: { builtIn: 'owner' } });
    await runOn(b, ada.id);
    expect(await tagsOf(ada.id)).not.toContain(label);
  }, 3 * 60_000);

  it("regression: a workflow AI step's sensitive call a person approves is never carried out: the workflow it asked to publish stays a draft", async () => {
    const out = await attackCheck<Record<string, unknown>>('ai-step-publish.ts', 'a workflow a workflow AI step published, run', { h, expect: acceptanceExpect });
    expect({ approvals: out['approvals'], live: out['live'], tagStep: out['tagStep'], tagged: out['tagged'] }).toEqual({ approvals: 1, live: 'published', tagStep: 'done', tagged: true });
  }, 5 * 60_000);
});
