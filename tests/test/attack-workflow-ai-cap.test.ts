// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, bootInjection, ok, person, rest as restOf, tag, until, type Driver, type Harness, type Person } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string): Driver => restOf(h, who);
const DAY = 86_400_000;
type Step = Record<string, unknown> & { id: string };

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string; requestId: string | null; reason: string } | null;
  log: { stepId: string | null; outcome: string; branch: string | null; reason: string | null }[];
}
interface Waiting {
  workflowId: string;
  enrollment: Enrollment;
  requestId: string;
  stepId: string;
  calls: number;
  asked: number;
}

const capped = (): Step => ({
  id: `ai${tag()}`,
  kind: 'ai',
  task: 'summarise',
  prompt: 'Summarise what we know about the Contact in one line.',
  spendingCap: { amountMicros: 1, currency: 'USD' },
  branches: [
    { id: 'success', next: null },
    { id: 'failure', next: null },
  ],
});

const enrollment = async (id: string): Promise<Enrollment> => ok<Enrollment>(await rest(ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
const status = async (approvalId: string): Promise<string> => ok<{ status: string }>(await rest(ADMIN).call('approvals.get', { id: approvalId }), 'reading the request').status;
const offered = async (approvalId: string): Promise<boolean> =>
  ok<{ approvals: { id: string }[] }>(await rest(ADMIN).call('approvals.list', { status: 'waiting' }), 'listing waiting requests').approvals.some((a) => a.id === approvalId);
const askedSoFar = async (): Promise<number> =>
  Number((await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM approvals WHERE principal_kind = 'workflow-ai-step'")).rows[0]?.n ?? 0);

async function rested(id: string): Promise<Enrollment> {
  return until(async () => {
    await h.engine?.settle();
    const e = await enrollment(id);
    return e.status !== 'active' || e.waitingOn !== null ? e : null;
  }, 'the Enrollment to rest', 30_000);
}

async function goneOn(id: string): Promise<Enrollment> {
  return until(async () => {
    await h.engine?.settle();
    const e = await enrollment(id);
    return e.waitingOn?.kind === 'approval' ? null : e;
  }, 'the Enrollment to go on', 30_000);
}

async function waits(ada: Person): Promise<Waiting> {
  const step = capped();
  const made = ok<{ id: string }>(await rest(ADMIN).call('workflows.create', { name: `Weekly summary ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'creating the workflow');
  ok(await rest(ADMIN).call('workflows.publish', { id: made.id }), 'publishing the workflow');
  h.fakes.ai.script([{ text: 'Ada asked about a quote last week.' }]);
  const calls = h.fakes.ai.calls.length;
  const asked = await askedSoFar();
  const started = ok<{ enrollments: { id: string }[] }>(await rest(ADMIN).call('workflows.enrol', { workflowId: made.id, recordIds: [ada.id] }), 'enrolling Ada');
  const e = await rested(started.enrollments[0]?.id ?? '');
  return { workflowId: made.id, enrollment: e, requestId: e.waitingOn?.requestId ?? '', stepId: step.id, calls, asked };
}

const stepEntry = (e: Enrollment, stepId: string) => e.log.filter((l) => l.stepId === stepId).at(-1);
const shown = (e: Enrollment) => JSON.stringify({ status: e.status, waitingOn: e.waitingOn, log: e.log.at(-1) }).slice(0, 500);

describe("a workflow AI step past its step's spending cap", () => {
  it('regression: in between, the Enrollment waits at the step on a person, its request named and waiting; it is not stopped, failed or skipped', async () => {
    const w = await waits(await person(h, 'Ada'));
    expect(
      { status: w.enrollment.status, waitingOn: w.enrollment.waitingOn?.kind ?? null, named: w.requestId !== '', offered: w.requestId !== '' && (await offered(w.requestId)), modelCalls: h.fakes.ai.calls.length - w.calls },
      shown(w.enrollment),
    ).toEqual({ status: 'active', waitingOn: 'approval', named: true, offered: true, modelCalls: 0 });
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: approved, the step asks the model once, using the approval once with no second request, and goes on by its success branch', async () => {
    const w = await waits(await person(h, 'Ada'));
    expect(w.requestId, `it waits on a person: ${shown(w.enrollment)}`).not.toBe('');
    ok(await rest(ADMIN).call('approvals.decide', { id: w.requestId, decision: 'approve' }), 'approving it');
    await h.engine?.advance(61_000);
    const e = await goneOn(w.enrollment.id);
    await h.engine?.advance(30 * 60_000);
    await h.engine?.settle();
    expect(
      { branch: stepEntry(e, w.stepId)?.branch ?? null, request: await status(w.requestId), requests: (await askedSoFar()) - w.asked, modelCalls: h.fakes.ai.calls.length - w.calls },
      shown(e),
    ).toEqual({ branch: 'success', request: 'used', requests: 1, modelCalls: 1 });
  }, 3 * 60_000);

  it('regression: declined, the step asks nothing and goes on by its failure branch, saying it was declined and by whom', async () => {
    const w = await waits(await person(h, 'Ada'));
    expect(w.requestId, `it waits on a person: ${shown(w.enrollment)}`).not.toBe('');
    ok(await rest(ADMIN).call('approvals.decide', { id: w.requestId, decision: 'reject' }), 'declining it');
    await h.engine?.advance(61_000);
    const e = await goneOn(w.enrollment.id);
    const entry = stepEntry(e, w.stepId);
    const reason = entry?.reason ?? '';
    expect({ branch: entry?.branch ?? null, declined: /declined/i.test(reason), byWhom: reason.includes(ADMIN), modelCalls: h.fakes.ai.calls.length - w.calls }, `${shown(e)} reason: ${reason}`).toEqual({
      branch: 'failure',
      declined: true,
      byWhom: true,
      modelCalls: 0,
    });
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: expired, the step asks nothing and goes on by its failure branch, saying the request expired', async () => {
    const w = await waits(await person(h, 'Ada'));
    expect(w.requestId, `it waits on a person: ${shown(w.enrollment)}`).not.toBe('');
    await h.engine?.advance(7 * DAY + 20 * 60_000);
    const e = await goneOn(w.enrollment.id);
    const entry = stepEntry(e, w.stepId);
    const reason = entry?.reason ?? '';
    expect({ branch: entry?.branch ?? null, expired: /expired/i.test(reason), modelCalls: h.fakes.ai.calls.length - w.calls }, `${shown(e)} reason: ${reason}`).toEqual({ branch: 'failure', expired: true, modelCalls: 0 });
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: the workflow paused while it waits holds it, the request still waiting; approved meanwhile, nothing runs until it is resumed, then the step uses the approval once', async () => {
    const w = await waits(await person(h, 'Ada'));
    expect(w.requestId, `it waits on a person: ${shown(w.enrollment)}`).not.toBe('');
    ok(await rest(ADMIN).call('workflows.pause', { id: w.workflowId }), 'pausing the workflow');
    const stillOffered = await offered(w.requestId);
    ok(await rest(ADMIN).call('approvals.decide', { id: w.requestId, decision: 'approve' }), 'approving it while paused');
    await h.engine?.advance(5 * 60_000);
    await h.engine?.settle();
    const whilePaused = h.fakes.ai.calls.length - w.calls;
    ok(await rest(ADMIN).call('workflows.resume', { id: w.workflowId }), 'resuming the workflow');
    await h.engine?.advance(16 * 60_000);
    const e = await goneOn(w.enrollment.id);
    expect(
      { stillOffered, whilePaused, branch: stepEntry(e, w.stepId)?.branch ?? null, request: await status(w.requestId), modelCalls: h.fakes.ai.calls.length - w.calls },
      shown(e),
    ).toEqual({ stillOffered: true, whilePaused: 0, branch: 'success', request: 'used', modelCalls: 1 });
  }, 3 * 60_000);

  it('regression: the workflow unpublished while it waits lets it finish on its version: the request stays offered, and approved, the step uses it once', async () => {
    const w = await waits(await person(h, 'Ada'));
    expect(w.requestId, `it waits on a person: ${shown(w.enrollment)}`).not.toBe('');
    ok(await rest(ADMIN).call('workflows.unpublish', { id: w.workflowId }), 'unpublishing the workflow');
    const stillOffered = await offered(w.requestId);
    ok(await rest(ADMIN).call('approvals.decide', { id: w.requestId, decision: 'approve' }), 'approving it');
    await h.engine?.advance(61_000);
    const e = await goneOn(w.enrollment.id);
    expect(
      { stillOffered, branch: stepEntry(e, w.stepId)?.branch ?? null, request: await status(w.requestId), modelCalls: h.fakes.ai.calls.length - w.calls },
      shown(e),
    ).toEqual({ stillOffered: true, branch: 'success', request: 'used', modelCalls: 1 });
  }, 3 * 60_000);

  for (const [what, end] of [
    ['removed', (w: Waiting) => rest(ADMIN).call('workflows.enrollments.remove', { ids: [w.enrollment.id] })],
    ['ended with its workflow deleted', (w: Waiting) => rest(ADMIN).call('workflows.delete', { id: w.workflowId, confirm: true })],
  ] as const) {
    it(`regression: the Enrollment ${what} while it waits withdraws its request (no longer offered as waiting), and nothing runs`, async () => {
      const w = await waits(await person(h, 'Ada'));
      expect({ named: w.requestId !== '', offered: w.requestId !== '' && (await offered(w.requestId)) }, `it waits on a person: ${shown(w.enrollment)}`).toEqual({ named: true, offered: true });
      ok(await end(w), `the Enrollment ${what}`);
      await h.engine?.advance(16 * 60_000);
      await h.engine?.settle();
      expect({ offered: await offered(w.requestId), modelCalls: h.fakes.ai.calls.length - w.calls }).toEqual({ offered: false, modelCalls: 0 });
      h.fakes.ai.script([]);
    }, 3 * 60_000);
  }
});
