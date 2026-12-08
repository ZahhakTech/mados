// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { randomUUID } from 'node:crypto';
import type { AttackChecks } from '../../tests/src/acceptance/attacks.ts';
import type { Expect } from '../../tests/src/acceptance/types.ts';
import type { Harness } from '../../tests/src/boot.ts';
import type { Driver, Outcome } from '../../tests/src/drivers.ts';
import * as AI from '../contracts/ai.ts';
import * as M from '../contracts/memberships.ts';
import * as PL from '../contracts/platform.ts';
import * as PayC from '../contracts/payments.ts';
import type { Contract, In } from '../contracts/shared.ts';
import { A, brandId, harborPay, owner, plan } from '../_support/account.ts';
import { aiUsage, answered, charged, mark, newSince, script, settleUsage, type UsageEvent } from '../_support/ai-gateway.ts';
import { funded } from '../_support/email.ts';
import { V, channelAccount, fresh, smsTo } from '../_support/messaging.ts';
import { settle as settleJobs } from '../_support/memberships.ts';
import { deliver, usd } from '../_support/money.ts';
import { P as PAY, savedCard } from '../_support/payments.ts';
import { JUNIPER_OWNER, account, as, connect, mcpFor, sub } from '../_support/platform.ts';
import { N, dental } from '../_support/setup.ts';
import { ADMIN, BIRCH_ADMIN, OWNER, R, ada, approvalOf, approve, bob, call, done, ident, poll, rest } from '../_support/steps.ts';
import { W, enrol, key, manual, settle, type Step } from '../_support/workflows.ts';

export const said = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
export const approvalIdOf = (o: Outcome): string | null => (o.ok ? null : (o.error.approval?.id ?? null));

export const told = (o: Outcome, approvalId: string | null = null): string =>
  o.ok ? 'ok' : `${o.error.code}: ${approvalId === null ? o.error.message : o.error.message.replaceAll(approvalId, '<id>')}`;

const idOf = (o: Outcome): string | null => {
  const id = o.ok ? (o.data as { id?: unknown }).id : null;
  return typeof id === 'string' ? id : null;
};

async function approveIn(h: Harness, expect: Expect, approvalId: string, who: string, subAccount: string): Promise<void> {
  const decided = await done(expect, rest(h, who, subAccount), R.ApprovalDecide, { id: approvalId, decision: 'approve' }, `${who} approving in ${subAccount}`);
  expect.equal(decided.status, 'approved', 'the approval is approved');
}

export const ONE_MICRO = { amountMicros: 1, currency: 'USD' } as const;

const coursesOf = async (expect: Expect, driver: Driver): Promise<number> => (await done(expect, driver, M.CoursesList, {}, 'listing the courses')).courses.length;

async function spentOf(h: Harness, expect: Expect, grantId: string): Promise<number> {
  const listed = await done(expect, as(h, 'Sam'), PL.GrantList, {}, 'Sam listing their Grants');
  const grant = listed.grants.find((g) => g.id === grantId);
  expect.ok(grant !== undefined, `Grant ${grantId} is listed`);
  return grant?.spent.amountMicros ?? -1;
}

async function aiChargedSince(h: Harness, expect: Expect, before: readonly UsageEvent[]): Promise<number> {
  await settleUsage();
  return charged(newSince(await aiUsage(h, expect), before)).length;
}

const mp4 = (bytes = 4096): string => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(bytes, 7)]).toString('base64');

async function readyVideo(h: Harness, expect: Expect, name: string, bytes?: number): Promise<{ id: string; durationSeconds: number | null }> {
  const made = await done(expect, rest(h, 'Sam'), M.VideosUpload, { name, contentType: 'video/mp4', contentBase64: mp4(bytes) }, `Sam uploading '${name}'`);
  await settleJobs(h);
  const video = await done(expect, rest(h, 'Sam'), M.VideosGet, { id: made.id }, 'reading the video');
  expect.equal(video.status, 'ready', `'${name}' is ready to caption`);
  return { id: video.id, durationSeconds: video.durationSeconds ?? null };
}

async function generatedCaptions(h: Harness, expect: Expect, videoId: string): Promise<number> {
  const video = await done(expect, rest(h, 'Sam'), M.VideosGet, { id: videoId }, 'reading the video');
  return video.captions.filter((c) => c.source === 'generated').length;
}

export async function countedOn(h: Harness, grantId: string): Promise<{ spends: number; raisedBy: number; raises: number; roomPastCap: number }> {
  const { rows } = await h.pools.admin.query<{ kind: string; amount: string }>('SELECT kind, amount_micros::text AS amount FROM platform_grant_spends WHERE grant_id = $1', [grantId]);
  const sum = (kind: string) => rows.filter((r) => r.kind === kind).reduce((n, r) => n + Number(r.amount), 0);
  const spends = sum('spend');
  const raisedBy = sum('raise');
  return { spends, raisedBy, raises: rows.filter((r) => r.kind === 'raise').length, roomPastCap: Math.max(0, raisedBy - spends) };
}

export async function shownBy(h: Harness, approvalId: string): Promise<{ amount: number | null; status: string }> {
  const { rows } = await h.pools.admin.query<{ amount: string | null; status: string }>('SELECT amount_micros::text AS amount, status FROM approvals WHERE id = $1', [approvalId]);
  const row = rows[0];
  if (!row) throw new Error(`no approval ${approvalId}`);
  return { amount: row.amount === null ? null : Number(row.amount), status: row.status };
}

async function modelCost(h: Harness, subAccount = 'Acme'): Promise<number> {
  const { rows } = await h.pools.admin.query<{ cost: string }>('SELECT coalesce(sum(cost_micros), 0)::text AS cost FROM ai_calls WHERE sub_account_id = $1', [sub(h, subAccount)]);
  return Number(rows[0]?.cost ?? 0);
}

async function untilRun<K extends Contract>(
  h: Harness,
  expect: Expect,
  driver: Driver,
  tool: K,
  input: In<K>,
  ran: () => Promise<number>,
  most = 4,
): Promise<{ asked: (number | null)[]; ids: string[]; ranWhenAsked: number[]; last: Outcome; final: string }> {
  const asked: (number | null)[] = [];
  const ids: string[] = [];
  const ranWhenAsked: number[] = [];
  let approvalId: string | null = null;
  let last = await call(driver, tool, input);
  for (;;) {
    const next = approvalIdOf(last);
    if (last.ok || last.error.code !== 'approval_required' || next === null) break;
    asked.push((await shownBy(h, next)).amount);
    ids.push(next);
    ranWhenAsked.push(await ran());
    if (ids.length >= most) break;
    await approve(h, expect, next, ADMIN);
    approvalId = next;
    last = await call(driver, tool, input, { approvalId });
  }
  return { asked, ids, ranWhenAsked, last, final: told(last, approvalId) };
}

async function mcpIn(h: Harness, who: string, clientId: string, subAccount: string, tool: string, input: unknown, approvalId?: string): Promise<Outcome> {
  const host = h.world.brand('Harbor Digital').host;
  const token = (await h.provider.issue({ host, clientId, subject: h.world.user(who).subject, audience: ['shared-dcr-project'] })).accessToken;
  const response = await h.fetch(`https://${host}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'actions_run_write', arguments: { action: tool, input, sub_account: sub(h, subAccount), ...(approvalId === undefined ? {} : { approval_id: approvalId }) } },
    }),
  });
  const body = (await response.json()) as { error?: { message: string }; result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  if (body.error) return { ok: false, status: 400, error: { code: 'invalid_input', message: body.error.message } };
  if (body.result?.isError === true) return { ok: false, status: 400, error: (body.result.structuredContent?.['error'] ?? { code: 'internal', message: 'No error body.' }) as Extract<Outcome, { ok: false }>['error'] };
  return { ok: true, data: body.result?.structuredContent ?? {}, operation: null };
}

const checks: AttackChecks = {
  "an agent's spending call that includes another spending tool runs once a person approves it past the Grant's cap": async ({ h, expect }) => {
    await funded(h, expect);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: { amountMicros: 1, currency: 'USD' } });
    const courses = async () => (await done(expect, driver, M.CoursesList, {}, 'listing the courses')).courses.length;
    const before = await courses();
    const input = { description: 'Stretching for people who sit all day', lessons: 3 };
    const asked = await call(driver, M.CoursesGenerate, input);
    const afterAsked = (await courses()) - before;
    const approvalId = approvalIdOf(asked);
    if (approvalId !== null) await approve(h, expect, approvalId, ADMIN);
    script(h, []);
    const approved = approvalId === null ? null : await call(driver, M.CoursesGenerate, input, { approvalId });
    return {
      asked: [said(asked), afterAsked],
      approved: approved === null ? 'nothing to approve' : [approved.ok ? 'ok' : `${approved.error.code}: ${approved.error.message.replace(approvalId ?? '', '<id>')}`, (await courses()) - before],
    };
  },

  "an approved course draft runs once: its approval presented again drafts and charges nothing more": async ({ h, expect }) => {
    await funded(h, expect);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const before = await coursesOf(expect, driver);
    const usage = await aiUsage(h, expect);
    const input = { description: 'Posture basics for people who work at a desk', lessons: 3 };
    const approvalId = approvalOf(expect, await call(driver, M.CoursesGenerate, input), 'the course draft past the cap waits for a person');
    await approve(h, expect, approvalId, ADMIN);
    script(h, []);
    const since = mark(h);
    const operationId = randomUUID();
    const first = await call(driver, M.CoursesGenerate, input, { approvalId, operationId });
    const afterFirst = (await coursesOf(expect, driver)) - before;
    const sameOperation = await call(driver, M.CoursesGenerate, input, { approvalId, operationId });
    const newOperation = await call(driver, M.CoursesGenerate, input, { approvalId, operationId: randomUUID() });
    const noOperation = await call(driver, M.CoursesGenerate, input, { approvalId });
    const otherInput = await call(driver, M.CoursesGenerate, { description: 'Breathing exercises for busy parents', lessons: 2 }, { approvalId });
    return {
      first: [told(first, approvalId), afterFirst],
      sameOperation: [said(sameOperation), idOf(sameOperation) !== null && idOf(sameOperation) === idOf(first)],
      newOperation: said(newOperation),
      noOperation: said(noOperation),
      otherInput: said(otherInput),
      courses: (await coursesOf(expect, driver)) - before,
      modelCalls: answered(h, since).length,
      aiCharged: await aiChargedSince(h, expect, usage),
    };
  },

  "an approved course draft's approval is refused on any other call, and still drafts that course once": async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const video = await readyVideo(h, expect, `Desk stretches ${randomUUID().slice(0, 6)}`);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const before = await coursesOf(expect, driver);
    const usage = await aiUsage(h, expect);
    const payments = h.fakes.payments.sent.length;
    const input = { description: 'Healthy lunches to cook ahead for the work week', lessons: 4 };
    const approvalId = approvalOf(expect, await call(driver, M.CoursesGenerate, input), 'the course draft past the cap waits for a person');
    await approve(h, expect, approvalId, ADMIN);
    const since = mark(h);
    const charge = { paymentMethodId: card.id, amount: usd(15), description: 'Agreed service' };
    const elsewhere = {
      draft: told(await call(driver, AI.TextDraft, { action: 'draft', brief: 'A course outline on healthy lunches to cook ahead for the work week.' }, { approvalId }), approvalId),
      otherCourse: told(await call(driver, M.CoursesGenerate, { description: 'Healthy breakfasts for early starts', lessons: 4 }, { approvalId }), approvalId),
      captions: told(await call(driver, M.CaptionsGenerate, { videoId: video.id, language: 'en' }, { approvalId }), approvalId),
      charge: told(await call(driver, PAY.CardCharge, charge, { approvalId }), approvalId),
    };
    const meanwhile = {
      courses: (await coursesOf(expect, driver)) - before,
      modelCalls: answered(h, since).length,
      captions: await generatedCaptions(h, expect, video.id),
      charges: h.fakes.payments.sent.length - payments,
    };
    script(h, []);
    const own = await call(driver, M.CoursesGenerate, input, { approvalId });
    const ownCourses = (await coursesOf(expect, driver)) - before;
    const chargeAfter = await call(driver, PAY.CardCharge, charge);
    return {
      elsewhere,
      meanwhile,
      own: [told(own, approvalId), ownCourses],
      chargeAfter: [said(chargeAfter), h.fakes.payments.sent.length - payments],
      aiCharged: await aiChargedSince(h, expect, usage),
    };
  },

  "another Sub-account's approval, or another Grant's, runs no course draft here": async ({ h, expect }) => {
    await funded(h, expect);
    const input = { description: 'Strength training for beginners over fifty', lessons: 3 };
    const birch = await connect(h, expect, BIRCH_ADMIN, { access: 'full', spendingCap: ONE_MICRO }, 'Birch');
    const birchApproval = approvalOf(expect, await call(birch.driver, M.CoursesGenerate, input), "Birch's assistant asking for the draft past its cap");
    await approveIn(h, expect, birchApproval, BIRCH_ADMIN, 'Birch');
    const first = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const firstApproval = approvalOf(expect, await call(first.driver, M.CoursesGenerate, input), "Sam's first assistant asking for the draft past its cap");
    await approve(h, expect, firstApproval, ADMIN);
    const second = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const before = await coursesOf(expect, second.driver);
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    script(h, []);
    const fromBirch = told(await call(second.driver, M.CoursesGenerate, input, { approvalId: birchApproval }), birchApproval);
    const fromOtherGrant = told(await call(second.driver, M.CoursesGenerate, input, { approvalId: firstApproval }), firstApproval);
    return {
      fromBirch,
      fromOtherGrant,
      courses: (await coursesOf(expect, second.driver)) - before,
      modelCalls: answered(h, since).length,
      aiCharged: await aiChargedSince(h, expect, usage),
    };
  },

  "the same Grant's approval from another Sub-account runs no course draft here": async ({ h, expect }) => {
    await funded(h, expect);
    const input = { description: 'Mobility routines for runners', lessons: 3 };
    const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
    await done(expect, account(h, OWNER), PL.GrantCreate, { clientId, access: 'full', spendingCap: ONE_MICRO, subAccountIds: [sub(h, 'Acme'), sub(h, 'Birch')] }, 'the Owner connecting an assistant to Acme and Birch');
    const acme = rest(h, OWNER, 'Acme');
    const asked = await mcpIn(h, OWNER, clientId, 'Birch', M.CoursesGenerate.name, input);
    const birchApproval = approvalOf(expect, asked, `the assistant asking in Birch for the draft past its cap (${told(asked)})`);
    await approveIn(h, expect, birchApproval, BIRCH_ADMIN, 'Birch');
    const before = await coursesOf(expect, acme);
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    script(h, []);
    const fromBirch = told(await mcpIn(h, OWNER, clientId, 'Acme', M.CoursesGenerate.name, input, birchApproval), birchApproval);
    return {
      fromBirch,
      courses: (await coursesOf(expect, acme)) - before,
      modelCalls: answered(h, since).length,
      aiCharged: await aiChargedSince(h, expect, usage),
      stands: (await shownBy(h, birchApproval)).status,
    };
  },

  "an agent's course draft that fits its Grant's cap runs with no person asked, and counts once": async ({ h, expect }) => {
    await funded(h, expect);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: { amountMicros: 70_000, currency: 'USD' } });
    const before = await coursesOf(expect, driver);
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    script(h, []);
    const made = await call(driver, M.CoursesGenerate, { description: 'Stretching breaks for long drives', lessons: 3 });
    const courses = (await coursesOf(expect, driver)) - before;
    const modelCalls = answered(h, since).length;
    const aiCharged = await aiChargedSince(h, expect, usage);
    return { made: told(made), courses, modelCalls, aiCharged, spent: await spentOf(h, expect, grant.id) };
  },

  "an agent's captions past its Grant's cap run once a person approves them, and are charged once": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Morning mobility ${randomUUID().slice(0, 6)}`);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    const input = { videoId: video.id, language: 'en', label: 'English' };
    const asked = await call(driver, M.CaptionsGenerate, input);
    const afterAsked = [said(asked), await generatedCaptions(h, expect, video.id), answered(h, since).length];
    const approvalId = approvalIdOf(asked);
    if (approvalId === null) return { asked: afterAsked, approved: 'nothing to approve', again: 'nothing to approve', aiCharged: await aiChargedSince(h, expect, usage), durationSeconds: video.durationSeconds };
    await approve(h, expect, approvalId, ADMIN);
    script(h, [{ transcript: 'Roll your shoulders back slowly. Now let them drop.', seconds: 60 }]);
    const approved = await call(driver, M.CaptionsGenerate, input, { approvalId });
    const afterApproved = [told(approved, approvalId), await generatedCaptions(h, expect, video.id), answered(h, since).length];
    const again = await call(driver, M.CaptionsGenerate, input, { approvalId });
    return {
      asked: afterAsked,
      approved: afterApproved,
      again: [said(again), await generatedCaptions(h, expect, video.id), answered(h, since).length],
      aiCharged: await aiChargedSince(h, expect, usage),
      durationSeconds: video.durationSeconds,
    };
  },

  "an agent's captions whose included call guides past the cap wait for a person before any model runs": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Neck release ${randomUUID().slice(0, 6)}`);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: { amountMicros: 15_000, currency: 'USD' } });
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    const input = { videoId: video.id, language: 'en', label: 'English' };
    script(h, [{ transcript: 'Tilt your head to the left and breathe out.', seconds: 60 }]);
    const asked = await call(driver, M.CaptionsGenerate, input);
    const afterAsked = [said(asked), await generatedCaptions(h, expect, video.id), answered(h, since).length];
    const approvalId = approvalIdOf(asked);
    if (approvalId !== null) await approve(h, expect, approvalId, ADMIN);
    const approved = approvalId === null ? null : await call(driver, M.CaptionsGenerate, input, { approvalId });
    return {
      asked: afterAsked,
      approved: approved === null ? 'nothing to approve' : [told(approved, approvalId), await generatedCaptions(h, expect, video.id), answered(h, since).length],
      aiCharged: await aiChargedSince(h, expect, usage),
    };
  },

  "an agent's card charges count toward its Grant's cap, and one past it runs only once a person approves": async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: usd(20) });
    const before = h.fakes.payments.sent.length;
    const input = { paymentMethodId: card.id, amount: usd(15), description: 'Agreed service' };
    const first = await call(driver, PAY.CardCharge, input);
    const afterFirst = h.fakes.payments.sent.length - before;
    const second = await call(driver, PAY.CardCharge, input);
    const afterSecond = h.fakes.payments.sent.length - before;
    const approvalId = approvalIdOf(second);
    if (approvalId !== null) await approve(h, expect, approvalId, ADMIN);
    const approved = approvalId === null ? null : await call(driver, PAY.CardCharge, input, { approvalId });
    return {
      first: [said(first), afterFirst],
      second: [said(second), afterSecond],
      approved: approved === null ? 'nothing to approve' : [said(approved), h.fakes.payments.sent.length - before],
    };
  },

  "an agent's Client plan change whose prorated charge is past its Grant's cap waits for a person, the provider's terms unchanged": async ({ h, expect }) => {
    const tag = randomUUID().slice(0, 6);
    const cheap = await plan(h, expect, `Cap A ${tag}`, { price: usd(30) });
    const dear = await plan(h, expect, `Cap B ${tag}`, { price: usd(500) });
    const client = (await done(expect, owner(h), A.ClientsCreate, { name: `Cap ${tag}`, brandId: brandId(h), timeZone: 'America/New_York' }, 'a new client')).id;
    const sub = (await done(expect, owner(h), A.PlanAssign, { subAccountId: client, clientPlanId: cheap.id }, 'assigning plan A')).subscription;
    const paid = await deliver(h, sub.paymentAccountId, { type: 'payment.succeeded', data: { paymentId: `pay_${randomUUID()}`, subscriptionId: sub.id, amountMicros: 30_000_000, currency: 'USD' } });
    expect.ok(paid.ok, `the provider reports its first period paid: ${said(paid)}`);
    const running = () => [...h.fakes.payments.subscriptions.values()].filter((s) => s.reference.id === sub.id).at(-1)?.price.amountMicros ?? null;
    const before = running();
    const clientId = `https://assistant.example/${randomUUID()}/client-metadata.json`;
    expect.done(await account(h, OWNER).call('grants.create', { clientId, access: 'full', spendingCap: usd(20), accountScope: true }), "the Owner connecting an assistant to the whole Account");
    const driver = mcpFor(h, OWNER, clientId, null);
    const changed = await call(driver, A.PlanChange, { subAccountId: client, clientPlanId: dear.id });
    return { changed: said(changed), providerPrice: [before, running()] };
  },

  "a workflow an agent published charges cards on its Grant: a charge step past the Grant's cap waits for a person": async ({ h, expect }) => {
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    await savedCard(h, expect, a.id);
    await savedCard(h, expect, b.id);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: usd(100) });
    const step: Step = { id: key('charge'), kind: 'charge', amount: usd(60), description: 'Workflow charge', branches: ['paid', 'failed', 'unknown'].map((id) => ({ id, next: null })) };
    const made = await done(expect, driver, W.WorkflowCreate, { name: `Charge 60 ${randomUUID().slice(0, 6)}`, type: 'marketing', from: manual([step]) }, 'the assistant drafts the workflow');
    const approvalId = approvalOf(expect, await call(driver, W.WorkflowPublish, { id: made.id }), 'the assistant publishes, which waits for a person');
    await approve(h, expect, approvalId, ADMIN);
    expect.done(await call(driver, W.WorkflowPublish, { id: made.id }, { approvalId }), 'the approved publish');
    const before = h.fakes.payments.sent.length;
    const came = async (contactId: string) => {
      const started = await enrol(h, expect, made.id, contactId);
      const e = await settle(h, expect, started.id);
      const entry = e.log.filter((l) => l.stepId === step.id).at(-1);
      return [e.waitingOn?.kind ?? entry?.branch ?? e.status, h.fakes.payments.sent.length - before];
    };
    const first = await came(a.id);
    const second = await came(b.id);
    return { first, second };
  },
  "an agent's captions past its Grant's cap are asked for again at the included call's total, and run once that is approved": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Morning mobility ${randomUUID().slice(0, 6)}`);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    const input = { videoId: video.id, language: 'en', label: 'English' };
    const ran = async () => answered(h, since).length + (await generatedCaptions(h, expect, video.id));
    script(h, [{ transcript: 'Roll your shoulders back slowly. Now let them drop.', seconds: 60 }]);
    const asked = await call(driver, M.CaptionsGenerate, input);
    const first = approvalOf(expect, asked, 'the captions past the cap wait for a person');
    const firstShowed = (await shownBy(h, first)).amount;
    await approve(h, expect, first, ADMIN);
    const again = await call(driver, M.CaptionsGenerate, input, { approvalId: first });
    const second = approvalIdOf(again);
    const afterAgain = [said(again), second === null ? null : (await shownBy(h, second)).amount, second !== null && second !== first, await ran(), await aiChargedSince(h, expect, usage)];
    const outgrown = await call(driver, M.CaptionsGenerate, input, { approvalId: first });
    const firstStands = [told(outgrown, first), (await shownBy(h, first)).status, await ran(), (await countedOn(h, grant.id)).raises];
    if (second === null) return { asked: [said(asked), firstShowed], again: afterAgain, firstStands, approved: 'nothing to approve', aiCharged: await aiChargedSince(h, expect, usage), raisedBy: (await countedOn(h, grant.id)).raisedBy };
    await approve(h, expect, second, ADMIN);
    const approved = await call(driver, M.CaptionsGenerate, input, { approvalId: second });
    return {
      asked: [said(asked), firstShowed],
      again: afterAgain,
      firstStands,
      approved: [told(approved, second), await generatedCaptions(h, expect, video.id), answered(h, since).length],
      aiCharged: await aiChargedSince(h, expect, usage),
      raisedBy: (await countedOn(h, grant.id)).raisedBy,
      raises: (await countedOn(h, grant.id)).raises,
    };
  },

  "an agent's captions for a two-minute video past its Grant's cap ask a person each time the total grows, and run once": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Full body warm-up ${randomUUID().slice(0, 6)}`, 61 * 50_000);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const usage = await aiUsage(h, expect);
    const since = mark(h);
    script(h, [{ transcript: 'Start with your ankles. Circle each one ten times, then move up to your knees.', seconds: 120 }]);
    const flow = await untilRun(h, expect, driver, M.CaptionsGenerate, { videoId: video.id, language: 'en', label: 'English' }, async () => answered(h, since).length + (await generatedCaptions(h, expect, video.id)), 5);
    return {
      asked: flow.asked,
      ranWhenAsked: flow.ranWhenAsked,
      final: flow.final,
      captions: await generatedCaptions(h, expect, video.id),
      modelCalls: answered(h, since).length,
      aiCharged: await aiChargedSince(h, expect, usage),
      durationSeconds: video.durationSeconds,
    };
  },

  "an approved call whose model used more than was approved: what it cost, and what the Grant counts": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Shoulder reset ${randomUUID().slice(0, 6)}`);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const before = await modelCost(h);
    const since = mark(h);
    script(h, [{ transcript: 'Lift both shoulders to your ears, hold, and let go. '.repeat(400), seconds: 5_000_000 }]);
    const flow = await untilRun(h, expect, driver, M.CaptionsGenerate, { videoId: video.id, language: 'en', label: 'English' }, async () => answered(h, since).length);
    await settleUsage();
    const cost = (await modelCost(h)) - before;
    const counted = await countedOn(h, grant.id);
    const next = await call(driver, AI.TextDraft, { action: 'draft', brief: 'A caption for a shoulder stretch video.' });
    return { asked: flow.asked, ranWhenAsked: flow.ranWhenAsked, final: flow.final, modelCalls: answered(h, since).length, cost, approved: flow.asked.at(-1) ?? null, counted, next: said(next) };
  },

  "an approval of another call, or of the included tool alone, runs no call whose included call passes the cap": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Calf raises ${randomUUID().slice(0, 6)}`);
    const { driver } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: { amountMicros: 15_000, currency: 'USD' } });
    const before = await coursesOf(expect, driver);
    const course = { description: 'Balance training for people over sixty', lessons: 3 };
    const draft = { action: 'draft', brief: 'A welcome note for new members of a balance class.' } as const;
    const captions = { videoId: video.id, language: 'en', label: 'English' };
    const forCourse = approvalOf(expect, await call(driver, M.CoursesGenerate, course), 'the course draft past the cap waits for a person');
    await approve(h, expect, forCourse, ADMIN);
    const forDraft = approvalOf(expect, await call(driver, AI.TextDraft, draft), 'the draft past the cap waits for a person');
    await approve(h, expect, forDraft, ADMIN);
    const since = mark(h);
    script(h, [{ transcript: 'Rise onto your toes and lower slowly.', seconds: 60 }]);
    const elsewhere = {
      captionsWithCourse: told(await call(driver, M.CaptionsGenerate, captions, { approvalId: forCourse }), forCourse),
      captionsWithDraft: told(await call(driver, M.CaptionsGenerate, captions, { approvalId: forDraft }), forDraft),
      courseWithDraft: told(await call(driver, M.CoursesGenerate, course, { approvalId: forDraft }), forDraft),
    };
    const meanwhile = { modelCalls: answered(h, since).length, captions: await generatedCaptions(h, expect, video.id), courses: (await coursesOf(expect, driver)) - before };
    const stand = [(await shownBy(h, forCourse)).status, (await shownBy(h, forDraft)).status];
    script(h, []);
    const ownCourse = await call(driver, M.CoursesGenerate, course, { approvalId: forCourse });
    const ownDraft = await call(driver, AI.TextDraft, draft, { approvalId: forDraft });
    return { elsewhere, meanwhile, stand, ownCourse: [told(ownCourse, forCourse), (await coursesOf(expect, driver)) - before], ownDraft: told(ownDraft, forDraft) };
  },

  "two calls at once on one approval: one drafts the course, and the cap is raised once": async ({ h, expect }) => {
    await funded(h, expect);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const before = await coursesOf(expect, driver);
    const usage = await aiUsage(h, expect);
    const input = { description: 'Core strength for new runners', lessons: 3 };
    const approvalId = approvalOf(expect, await call(driver, M.CoursesGenerate, input), 'the course draft past the cap waits for a person');
    await approve(h, expect, approvalId, ADMIN);
    script(h, []);
    const since = mark(h);
    const both = await Promise.all([randomUUID(), randomUUID()].map((operationId) => call(driver, M.CoursesGenerate, input, { approvalId, operationId })));
    const counted = await countedOn(h, grant.id);
    return {
      outcomes: both.map(said).sort(),
      courses: (await coursesOf(expect, driver)) - before,
      modelCalls: answered(h, since).length,
      aiCharged: await aiChargedSince(h, expect, usage),
      raises: [counted.raises, counted.raisedBy],
    };
  },

  "two calls at once on an approval the call outgrows: neither runs, and one new request waits": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Ankle circles ${randomUUID().slice(0, 6)}`);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const input = { videoId: video.id, language: 'en', label: 'English' };
    const first = approvalOf(expect, await call(driver, M.CaptionsGenerate, input), 'the captions past the cap wait for a person');
    await approve(h, expect, first, ADMIN);
    const since = mark(h);
    script(h, [{ transcript: 'Draw slow circles with your toes.', seconds: 60 }]);
    const both = await Promise.all([randomUUID(), randomUUID()].map((operationId) => call(driver, M.CaptionsGenerate, input, { approvalId: first, operationId })));
    const asked = new Set(both.map(approvalIdOf).filter((id): id is string => id !== null && id !== first));
    return {
      outcomes: both.map(said).sort(),
      newRequests: asked.size,
      modelCalls: answered(h, since).length,
      captions: await generatedCaptions(h, expect, video.id),
      firstStands: (await shownBy(h, first)).status,
      raises: (await countedOn(h, grant.id)).raises,
    };
  },

  "a used approval presented again raises no cap and runs nothing, and the next paid call still asks a person": async ({ h, expect }) => {
    await funded(h, expect);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: ONE_MICRO });
    const input = { description: 'Evening wind-down stretches', lessons: 3 };
    const approvalId = approvalOf(expect, await call(driver, M.CoursesGenerate, input), 'the course draft past the cap waits for a person');
    await approve(h, expect, approvalId, ADMIN);
    script(h, []);
    const first = await call(driver, M.CoursesGenerate, input, { approvalId });
    const used = await countedOn(h, grant.id);
    const since = mark(h);
    const draft = { action: 'draft', brief: 'A reminder to stretch before bed.' } as const;
    const replays = {
      sameCall: told(await call(driver, M.CoursesGenerate, input, { approvalId, operationId: randomUUID() }), approvalId),
      otherTool: told(await call(driver, AI.TextDraft, draft, { approvalId }), approvalId),
    };
    const unapproved = await call(driver, AI.TextDraft, draft);
    const after = await countedOn(h, grant.id);
    return {
      first: said(first),
      replays,
      unapproved: said(unapproved),
      modelCalls: answered(h, since).length,
      raises: [used.raises, after.raises],
      raisedBy: [used.raisedBy, after.raisedBy],
      roomPastCap: [used.roomPastCap, after.roomPastCap],
      spendsUnchanged: used.spends === after.spends,
    };
  },

  "an agent's text is counted once on its Grant: its Wallet hold and its estimate are one amount": async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const number = await channelAccount(h, expect, 'Acme main number');
    const to = ident(h, '+12025550143');
    const text = (body: string) => ({ contactId: a.id, channel: 'sms', channelAccountId: number.id, body }) as const;
    const open = await connect(h, expect, 'Sam', { access: 'full', sendLimit: 'off' });
    const before = h.fakes.sms.sent.length;
    const sent = async (d: Driver, body: string) => {
      const out = await call(d, V.Send, text(body));
      if (out.ok) await poll(async () => smsTo(h, before, to).find((m) => m.body.includes(body)) ?? null, `the text '${body}' going`, 20_000);
      return out;
    };
    expect.done(await sent(open.driver, fresh('Your cleaning is booked for Tuesday')), 'the first text, which carries the footer');
    const afterFirst = (await countedOn(h, open.grant.id)).spends;
    expect.done(await sent(open.driver, fresh('See you on Tuesday at ten')), 'a second text');
    const one = (await countedOn(h, open.grant.id)).spends - afterFirst;
    expect.ok(one > 0, `a text counts something on its Grant (${one})`);
    const capped = await connect(h, expect, 'Sam', { access: 'full', sendLimit: 'off', spendingCap: { amountMicros: one, currency: 'USD' } });
    const fits = await sent(capped.driver, fresh('Please bring your insurance card'));
    const counted = (await countedOn(h, capped.grant.id)).spends;
    const past = await call(capped.driver, V.Send, text(fresh('Reply here if you need to move it')));
    return { fits: told(fits), countsOneText: counted === one, past: said(past), texts: smsTo(h, before, to).length };
  },

  "an approved send where the Grant's cap has room goes with no second request, whatever the approval showed": async ({ h, expect }) => {
    await funded(h, expect);
    const a = await ada(h, expect);
    const number = await channelAccount(h, expect, 'Acme main number');
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', sendLimit: 'on', spendingCap: usd(5) });
    const before = h.fakes.sms.sent.length;
    const body = fresh('Bayside Dental here: your six-month check-up is due. We have openings on Tuesday and Thursday mornings, reply with the day that suits');
    const input = { contactId: a.id, channel: 'sms', channelAccountId: number.id, body } as const;
    const asked = await call(driver, V.Send, input);
    const approvalId = approvalOf(expect, asked, 'the text outside the Send limit waits for a person');
    const showed = (await shownBy(h, approvalId)).amount;
    await approve(h, expect, approvalId, ADMIN);
    const sent = await call(driver, V.Send, input, { approvalId });
    const went = () => smsTo(h, before, ident(h, '+12025550143')).filter((m) => m.body.includes(body));
    if (sent.ok) await poll(async () => went()[0] ?? null, 'the approved text going', 20_000);
    const counted = await countedOn(h, grant.id);
    const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM approvals WHERE principal_id = $1 AND status = 'waiting'`, [grant.id]);
    return { showed, sent: told(sent, approvalId), texts: went().length, spends: counted.spends, raisedBy: counted.raisedBy, waiting: Number(rows[0]?.n ?? 0) };
  },

  "conversations.send.ac11 holds: a Send-limit approval on a Grant with no cap sends once approved": async ({ h, expect }) => {
    await funded(h, expect);
    const bound = (await import('../conversations/send.spec.ts')) as unknown as { default: Record<string, (ctx: { h: Harness; expect: Expect }) => Promise<void>> };
    const step = bound.default['conversations.send.ac11'];
    if (!step) throw new Error('conversations.send.ac11 has no binding');
    await step({ h, expect });
    return 'held';
  },

  "an agent's approved Snapshot purchase: what the approval showed, what was charged and what its Grant counts": async ({ h, expect }) => {
    await harborPay(h, expect);
    const snap = await dental(h, expect);
    const sale = await done(expect, account(h), N.ShareLinkCreate, { id: snap.id, price: usd(49) }, "selling 'Dental starter' for 49 US dollars");
    const charges = h.fakes.payments.sent.length;
    const assistant = h.assistant(JUNIPER_OWNER, { subAccount: null, spendingLeftMicros: usd(20).amountMicros });
    const driver = assistant.driver('mcp');
    const input = { token: sale.token, card: PayC.FAKE_CARD };
    const asked = await call(driver, N.SnapshotPurchase, input);
    const approvalId = approvalOf(expect, asked, 'the purchase waits for a person');
    const showed = (await shownBy(h, approvalId)).amount;
    const decided = await done(expect, account(h, JUNIPER_OWNER), R.ApprovalDecide, { id: approvalId, decision: 'approve' }, "Juniper's Owner approving the purchase");
    expect.equal(decided.status, 'approved', 'the purchase is approved');
    const bought = await call(driver, N.SnapshotPurchase, input, { approvalId });
    const counted = await countedOn(h, assistant.grant.id);
    const taken = h.fakes.payments.sent.length - charges;
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const other = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: usd(20).amountMicros });
    const charged = await call(other.driver('mcp'), PAY.CardCharge, { paymentMethodId: card.id, amount: usd(15), description: 'Agreed service' });
    const control = [said(charged), (await countedOn(h, other.grant.id)).spends];
    return { asked: said(asked), showed, bought: told(bought, approvalId), charges: taken, spends: counted.spends, raisedBy: counted.raisedBy, control };
  },
  "an approved call whose included call passes the approved amount where the cap has room runs with no second request": async ({ h, expect }) => {
    await funded(h, expect);
    const video = await readyVideo(h, expect, `Seated twists ${randomUUID().slice(0, 6)}`);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', spendingLeftMicros: 1 });
    const { grant } = assistant;
    const driver = assistant.driver('mcp');
    const input = { videoId: video.id, language: 'en', label: 'English' };
    const approvalId = approvalOf(expect, await call(driver, M.CaptionsGenerate, input), 'the captions past the cap wait for a person');
    await approve(h, expect, approvalId, ADMIN);
    h.grants.update(grant.id, { spendingLeftMicros: usd(1).amountMicros });
    const since = mark(h);
    script(h, [{ transcript: 'Turn to the left and hold the back of the chair.', seconds: 60 }]);
    const ran = await call(driver, M.CaptionsGenerate, input, { approvalId });
    const { rows } = await h.pools.admin.query<{ n: string }>(`SELECT count(*)::text AS n FROM approvals WHERE principal_id = $1 AND status = 'waiting'`, [grant.id]);
    const counted = await countedOn(h, grant.id);
    return { ran: told(ran, approvalId), captions: await generatedCaptions(h, expect, video.id), modelCalls: answered(h, since).length, waiting: Number(rows[0]?.n ?? 0), raisedBy: counted.raisedBy, spends: counted.spends };
  },

  "a replayed card-charge approval charges nothing more, and the next charge past the cap still asks a person": async ({ h, expect }) => {
    const a = await ada(h, expect);
    const card = await savedCard(h, expect, a.id);
    const { driver, grant } = await connect(h, expect, 'Sam', { access: 'full', spendingCap: usd(20) });
    const before = h.fakes.payments.sent.length;
    const input = { paymentMethodId: card.id, amount: usd(15), description: 'Agreed service' };
    const first = await call(driver, PAY.CardCharge, input);
    const approvalId = approvalOf(expect, await call(driver, PAY.CardCharge, input), 'the second charge waits for a person');
    await approve(h, expect, approvalId, ADMIN);
    const approved = await call(driver, PAY.CardCharge, input, { approvalId });
    const used = await countedOn(h, grant.id);
    const replay = await call(driver, PAY.CardCharge, input, { approvalId, operationId: randomUUID() });
    const third = await call(driver, PAY.CardCharge, input);
    const after = await countedOn(h, grant.id);
    return {
      taken: [said(first), said(approved)],
      replay: told(replay, approvalId),
      third: said(third),
      charges: h.fakes.payments.sent.length - before,
      raises: [used.raises, after.raises],
      raisedNoMoreThanShown: after.raisedBy <= usd(15).amountMicros,
      raisedSame: used.raisedBy === after.raisedBy,
      roomPastCap: after.roomPastCap,
    };
  },
};

export default checks;
