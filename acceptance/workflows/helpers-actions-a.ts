// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import * as CS from '../contracts/consent.ts';
import { ACCOUNT_TOOLS, READ_TOOLS, channelAccount, type ChannelAccount } from '../_support/messaging.ts';
import {
  ADMIN, CAST_TOOLS, R, RUN_TOOLS, USER, VIEW_ONLY, W, call, done, draft, entries, forbidden, lacking, live, manual, poll, rest, role, run, skipped, unchanged, userId, withRole,
  type Definition, type Enrollment, type Entry, type Step,
} from '../_support/workflows.ts';
import { withPublisherRole } from './helpers-run.ts';

export const CORE: readonly string[] = [...RUN_TOOLS, ...CAST_TOOLS];
export const SENDING: readonly string[] = [...CORE, ...ACCOUNT_TOOLS, ...READ_TOOLS, 'consent.record'];
export const ATTENTION: readonly string[] = ['needs-attention.list'];
export const UNDO: readonly string[] = ['activity-log.undo'];
export const REFUSED: readonly string[] = ['workflows.create', 'workflows.get'];

export async function addRefused(h: Harness, expect: Expect, name: string, step: Step): Promise<void> {
  const w = await draft(h, expect, name, manual([]));
  await withRole(h, USER, VIEW_ONLY, async () => {
    forbidden(expect, await call(rest(h, USER), W.WorkflowUpdate, { id: w.id, patch: { steps: [step] } }), `adding a ${step.kind} step without edit in Workflows`);
  });
  await unchanged(h, expect, w, `after the refused ${step.kind} step`);
}

export function publisherRoleLoses<T>(h: Harness, module: string, action: string, fn: (lose: () => Promise<void>) => Promise<T>): Promise<T> {
  return withPublisherRole(h, USER, role(), (change) => fn(() => change(lacking(module, [action]))));
}

export async function asksToRepublish(h: Harness, expect: Expect, name: string, what: string): Promise<void> {
  const text = await poll(async () => {
    const outcome = await rest(h, ADMIN).call('needs-attention.list', {});
    const now = outcome.ok ? JSON.stringify(outcome.data).toLowerCase() : '';
    return /republish|publish (?:the workflow|it) again/.test(now) && now.includes(name.toLowerCase()) ? now : null;
  }, `${what}: Needs attention asking an Admin to republish '${name}'`, 10_000);
  expect.ok(text.length > 0, `${what}: Needs attention asks an Admin to republish '${name}'`);
}

export async function lostRight(
  h: Harness,
  expect: Expect,
  options: { name: string; definition: Definition; recordId: string; module: string; action: string; stepId: string; words?: readonly string[] },
  check: (e: Enrollment) => Promise<void> = () => Promise.resolve(),
): Promise<Enrollment> {
  return publisherRoleLoses(h, options.module, options.action, async (lose) => {
    const w = await live(h, expect, options.name, options.definition);
    await lose();
    const e = await run(h, expect, w.id, options.recordId);
    skipped(expect, e, options.stepId, options.words ?? [], `the publisher's Role lost ${options.action} in ${options.module}`);
    await asksToRepublish(h, expect, options.name, `the publisher's Role lost ${options.action} in ${options.module}`);
    await check(e);
    return e;
  });
}

export function movedToRoleWithout<T>(h: Harness, module: string, action: string, fn: () => Promise<T>): Promise<T> {
  return withRole(h, USER, lacking(module, [action]), fn);
}

export async function byWorkflow(h: Harness, expect: Expect, ids: string | readonly string[], workflowId: string, publisher: string | null, what: string): Promise<Entry> {
  const found = (await entries(h, ids)).filter((e) => e.principalKind === 'workflow' && e.principalId === workflowId).at(-1);
  expect.ok(found, `${what}: an Activity log entry names the workflow`);
  if (!found) throw new Error('unreachable');
  if (publisher !== null) expect.equal(found.onBehalfOf, userId(h, publisher), `${what}: the entry names ${publisher} as the workflow's publisher`);
  return found;
}

export async function noneByWorkflow(h: Harness, expect: Expect, ids: string | readonly string[], workflowId: string, what: string): Promise<void> {
  const found = (await entries(h, ids)).filter((e) => e.principalKind === 'workflow' && e.principalId === workflowId);
  expect.equal(found.length, 0, `${what}: nothing is logged by the workflow`);
}

export function undo(h: Harness, entryId: string, who = ADMIN): Promise<Outcome> {
  return call(rest(h, who), R.ActivityUndo, { entryId });
}

export function mainNumber(h: Harness, expect: Expect): Promise<ChannelAccount> {
  return channelAccount(h, expect, 'Acme main number');
}

export async function consent(h: Harness, expect: Expect, contactId: string, destination: { phone: string } | { email: string }, channel: string, purpose = 'marketing'): Promise<void> {
  await done(expect, rest(h, ADMIN), CS.ConsentRecord, { contactId, destination, channel, purpose, source: 'acceptance step', wording: 'Yes, you may message me.' }, `recording ${purpose} consent on ${channel}`);
}

export async function readyToText(h: Harness, expect: Expect, contact: { id: string; phone: string | null }): Promise<ChannelAccount> {
  const account = await mainNumber(h, expect);
  if (!contact.phone) throw new Error('the Contact has no phone');
  await consent(h, expect, contact.id, { phone: contact.phone }, 'sms');
  return account;
}

export async function withdraw(h: Harness, expect: Expect, contactId: string, destination: { phone: string } | { email: string }, channel: string, purpose = 'marketing'): Promise<void> {
  await done(expect, rest(h, ADMIN), CS.ConsentWithdraw, { contactId, destination, channel, purpose, method: 'staff-request' }, `withdrawing ${purpose} consent on ${channel}`);
}

export function reasonOf(e: Enrollment, stepId: string): string {
  return (e.log.filter((l) => l.stepId === stepId).at(-1)?.reason ?? '').toLowerCase();
}
