// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Driver } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as O from '../contracts/opportunities.ts';
import * as S from '../contracts/shared-items.ts';
import * as N from '../contracts/snapshots.ts';
import * as W from '../contracts/workflows.ts';
import type { In, Out } from '../contracts/shared.ts';
import { OWNER, account, as, memo, sub, uid } from './platform.ts';
import { done } from './steps.ts';
import { key, manual, sms } from './workflows.ts';

export { N, O, S, W };
export type Item = Out<typeof S.SharedItemCreate>;
export type Copy = Out<typeof S.SharedItemGet>['copies'][number];

export const adminOf = (subAccount: string): string => `${subAccount} Admin`;
export const inSub = (h: Harness, subAccount: string): Driver => as(h, adminOf(subAccount), subAccount);

export const stages = (...names: string[]) => ({ stages: names.map((name) => ({ key: name.toLowerCase().replace(/\s+/g, '-'), name })) });

export async function salesItem(h: Harness, expect: Expect, linkTo: string[], names = ['New', 'Proposal', 'Won back'], name = 'Sales'): Promise<Item> {
  const item = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'pipeline', name, definition: stages(...names) }, `Harbor's pipeline '${name}'`);
  if (!linkTo.length) return item;
  return (await done(expect, account(h, OWNER), S.SharedItemLink, { id: item.id, subAccountIds: linkTo.map((n) => sub(h, n)) }, `linking '${name}' to ${linkTo.join(' and ')}`)).item;
}

export function introCallV1(h: Harness): S.CalendarDefinitionIn {
  return {
    name: 'Intro call',
    timeZone: 'Europe/London',
    durationMinutes: 30,
    assignment: { mode: 'one', userIds: [uid(h, OWNER)], bookerPicks: false },
    bindings: [{ name: 'user-to-book', kind: 'user' }],
  };
}

export function introCallV2(h: Harness): S.CalendarDefinitionIn {
  return { ...introCallV1(h), durationMinutes: 45 };
}

export async function introCall(h: Harness, expect: Expect): Promise<Item> {
  return done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'calendar', name: 'Intro call', definition: introCallV1(h) }, "Harbor's Calendar 'Intro call'");
}

export async function frontDeskItem(h: Harness, expect: Expect, linkTo: string[] = []): Promise<Item> {
  const item = await done(expect, account(h, OWNER), S.SharedItemCreate, { kind: 'role', name: 'Front desk', definition: { rights: { contacts: ['view', 'create'] } } }, "Harbor's Role 'Front desk'");
  if (!linkTo.length) return item;
  return (await done(expect, account(h, OWNER), S.SharedItemLink, { id: item.id, subAccountIds: linkTo.map((n) => sub(h, n)) }, `linking 'Front desk' to ${linkTo.join(' and ')}`)).item;
}

export async function item(h: Harness, expect: Expect, id: string, who = OWNER): Promise<Item> {
  return done(expect, account(h, who), S.SharedItemGet, { id }, 'reading the Shared item');
}

export function copyIn(h: Harness, it: Item, subAccount: string): Copy {
  const found = it.copies.find((c) => c.subAccountId === sub(h, subAccount));
  if (!found) throw new Error(`no copy of '${it.name}' in ${subAccount}: ${JSON.stringify(it.copies)}`);
  return found;
}

export async function pipeline(h: Harness, expect: Expect, subAccount: string, id: string) {
  return done(expect, inSub(h, subAccount), O.PipelineGet, { id }, `reading ${subAccount}'s pipeline`);
}

export const stageNames = (p: { stages: { name: string }[] }) => p.stages.map((s) => s.name);

export async function addStage(h: Harness, expect: Expect, subAccount: string, pipelineId: string, name: string) {
  const p = await pipeline(h, expect, subAccount, pipelineId);
  return done(expect, inSub(h, subAccount), O.PipelineUpdate, { id: pipelineId, stages: [...p.stages.map((s) => ({ id: s.id, name: s.name })), { name }] }, `adding '${name}'`);
}

export async function waitPush(h: Harness, expect: Expect, id: string, who = OWNER) {
  const until = Date.now() + 60_000;
  for (;;) {
    const push = await done(expect, account(h, who), S.PushGet, { id }, 'reading the push');
    if (push.status !== 'running') return push;
    if (Date.now() > until) throw new Error('timed out waiting for the push');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const WORKFLOW_TOOLS = ['workflows.create', 'workflows.get'] as const;
export type Workflow = Out<typeof W.WorkflowGet>;

export const texting = (body: string, before: W.Step[] = []): W.DefinitionIn => manual([...before, sms(body)]);

export async function workflow(h: Harness, expect: Expect, subAccount: string, name: string, definition = texting(`Hello from ${name}`)): Promise<Workflow> {
  return done(expect, inSub(h, subAccount), W.WorkflowCreate, { name, type: 'marketing', from: definition }, `making the workflow '${name}' in ${subAccount}`);
}

export async function workflowOf(h: Harness, expect: Expect, subAccount: string, id: string): Promise<Workflow> {
  return done(expect, inSub(h, subAccount), W.WorkflowGet, { id }, `reading a workflow in ${subAccount}`);
}

export async function rewrite(h: Harness, expect: Expect, subAccount: string, id: string, definition: W.DefinitionIn, what: string): Promise<Workflow> {
  return done(expect, inSub(h, subAccount), W.WorkflowUpdate, { id, definition }, what);
}

export const SETUP_TOOLS = ['pipelines.create', 'pipelines.list', ...WORKFLOW_TOOLS] as const;

export async function setupOf(h: Harness, expect: Expect, subAccount: string) {
  return memo(h, `setup ${subAccount}`, async () => {
    const d = inSub(h, subAccount);
    const sales = await done(expect, d, O.PipelineCreate, { name: 'Sales', stages: [{ name: 'New' }, { name: 'Proposal' }] }, `'Sales' in ${subAccount}`);
    const renewals = await done(expect, d, O.PipelineCreate, { name: 'Renewals', stages: [{ name: 'Renewal due' }, { name: 'Renewed' }] }, `'Renewals' in ${subAccount}`);
    const welcome = await workflow(h, expect, subAccount, 'Welcome', texting('Welcome', [{ id: key('opp'), kind: 'opportunity', pipelineId: sales.id, stageId: sales.stages[0]!.id }]));
    const others: Workflow[] = [];
    for (const name of ['Reminder', 'Follow up', 'Review ask']) others.push(await workflow(h, expect, subAccount, name));
    return { sales, renewals, welcome, workflows: [welcome, ...others] };
  });
}

export async function dental(h: Harness, expect: Expect, from = 'Acme') {
  await setupOf(h, expect, from);
  return memo(h, `dental ${from}`, () =>
    done(
      expect,
      account(h, OWNER),
      N.SnapshotCreate,
      { name: 'Dental starter', fromSubAccountId: sub(h, from), items: [{ kind: 'pipeline', all: true }, { kind: 'workflow', all: true }] },
      `making 'Dental starter' from ${from}`,
    ),
  );
}

export async function waitJob(h: Harness, expect: Expect, jobId: string, who = OWNER) {
  const until = Date.now() + 60_000;
  for (;;) {
    const job = (await done(expect, account(h, who), N.HistoryGet, { jobId }, 'reading the job')).jobs.find((j) => j.jobId === jobId);
    if (job && job.status !== 'running') return job;
    if (Date.now() > until) throw new Error('timed out waiting for the Snapshot job');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function apply(h: Harness, expect: Expect, input: In<typeof N.SnapshotApply>, what: string, who = OWNER) {
  const job = await done(expect, account(h, who), N.SnapshotApply, input, what);
  return waitJob(h, expect, job.jobId, who);
}

export async function updateApplied(h: Harness, expect: Expect, input: In<typeof N.UpdateApplied>, what: string, who = OWNER) {
  const job = await done(expect, account(h, who), N.UpdateApplied, input, what);
  return waitJob(h, expect, job.jobId, who);
}
