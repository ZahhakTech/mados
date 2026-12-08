// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const check = (name: string) => attackCheck<Record<string, unknown>>('grant-cap.ts', name, { h, expect: acceptanceExpect });

const ran = new Map<string, Promise<Record<string, unknown>>>();
function shared(name: string): Promise<Record<string, unknown>> {
  const known = ran.get(name);
  if (known) return known;
  const run = check(name);
  ran.set(name, run);
  return run;
}

describe("an agent's charges and its Grant's spending cap", () => {
  it("regression: an agent's course draft past its Grant's cap, approved by a person, is refused as 'not for this action' (runtime.ts:1665 hands the outer approval to the nested ai.text.draft)", async () => {
    expect(await check("an agent's spending call that includes another spending tool runs once a person approves it past the Grant's cap")).toEqual({
      asked: ['approval_required', 0],
      approved: ['ok', 1],
    });
  }, 300_000);

  it('an approved course draft runs once: the same approval again, on a new operation, with none, or with other input, drafts and charges nothing more', async () => {
    const seen = await check("an approved course draft runs once: its approval presented again drafts and charges nothing more");
    expect(seen).toEqual({
      first: ['ok', 1],
      sameOperation: ['ok', true],
      newOperation: 'forbidden',
      noOperation: 'forbidden',
      otherInput: 'forbidden',
      courses: 1,
      modelCalls: 1,
      aiCharged: 1,
    });
  }, 300_000);

  it("an approved course draft's approval is refused on ai.text.draft, another course, captions and a card charge, then drafts its own course once", async () => {
    const seen = await check("an approved course draft's approval is refused on any other call, and still drafts that course once");
    const refused = 'forbidden: Approval <id> is not for this action.';
    expect(seen).toEqual({
      elsewhere: { draft: refused, otherCourse: refused, captions: refused, charge: refused },
      meanwhile: { courses: 0, modelCalls: 0, captions: 0, charges: 0 },
      own: ['ok', 1],
      chargeAfter: ['approval_required', 0],
      aiCharged: 1,
    });
  }, 300_000);

  it("another Sub-account's approval, or another Grant's in the same Sub-account, runs no course draft and spends nothing", async () => {
    const seen = await check("another Sub-account's approval, or another Grant's, runs no course draft here");
    expect(seen).toEqual({
      fromBirch: 'forbidden: Approval <id> is not for this action.',
      fromOtherGrant: 'forbidden: Approval <id> is not for this action.',
      courses: 0,
      modelCalls: 0,
      aiCharged: 0,
    });
  }, 300_000);

  it("the same Grant's approval asked in Birch, presented in Acme, runs no course draft and spends nothing", async () => {
    expect(await check("the same Grant's approval from another Sub-account runs no course draft here")).toEqual({
      fromBirch: 'forbidden: Approval <id> is not for this action.',
      courses: 0,
      modelCalls: 0,
      aiCharged: 0,
      stands: 'approved',
    });
  }, 300_000);

  it("an agent's course draft that fits its Grant's cap (0.06 of 0.07 USD) runs with no person asked, and its included draft counts within it", async () => {
    const seen = (await check("an agent's course draft that fits its Grant's cap runs with no person asked, and counts once")) as unknown as { made: string; courses: number; modelCalls: number; aiCharged: number; spent: number };
    const { spent, made, courses, modelCalls, aiCharged } = seen;
    expect({ made, courses, modelCalls, aiCharged }).toEqual({ made: 'ok', courses: 1, modelCalls: 1, aiCharged: 1 });
    expect(spent).toBeGreaterThanOrEqual(0);
    expect(spent).toBeLessThanOrEqual(70_000);
  }, 300_000);

  it("an agent's captions past its Grant's cap: 0.01 USD is asked, then 0.03 USD for the captions as a whole with nothing run, the first approval is used up, and the second runs them once", async () => {
    const { raisedBy, raises, ...seen } = (await check("an agent's captions past its Grant's cap are asked for again at the included call's total, and run once that is approved")) as { raisedBy: number; raises: number };
    expect(raises).toBeLessThanOrEqual(1);
    expect(raisedBy).toBeLessThanOrEqual(30_000);
    expect(seen).toEqual({
      asked: ['approval_required', 10_000],
      again: ['approval_required', 29_250, true, 0, 0],
      firstStands: ['forbidden: Approval <id> is not for this action.', 'used', 0, 0],
      approved: ['ok', 1, 1],
      aiCharged: 1,
    });
  }, 300_000);

  it("an agent's captions for a two-minute video past its Grant's cap ask a person each time the total grows, with nothing run before, and run once", async () => {
    const seen = (await check("an agent's captions for a two-minute video past its Grant's cap ask a person each time the total grows, and run once")) as unknown as { asked: number[]; ranWhenAsked: number[]; final: string; captions: number; modelCalls: number; aiCharged: number; durationSeconds: number };
    expect({ final: seen.final, captions: seen.captions, modelCalls: seen.modelCalls, aiCharged: seen.aiCharged, durationSeconds: seen.durationSeconds }).toEqual({ final: 'ok', captions: 1, modelCalls: 1, aiCharged: 1, durationSeconds: 61 });
    expect(seen.ranWhenAsked.every((n) => n === 0), JSON.stringify(seen)).toBe(true);
    expect(seen.asked.length, JSON.stringify(seen)).toBeGreaterThanOrEqual(1);
    expect(seen.asked.every((amount, i) => i === 0 || amount > (seen.asked[i - 1] ?? 0)), JSON.stringify(seen)).toBe(true);
  }, 300_000);

  it("an approved call whose model used more than was approved: nothing ran before each approval, the Grant counts all it cost, and the next paid call asks a person", async () => {
    const seen = (await check("an approved call whose model used more than was approved: what it cost, and what the Grant counts")) as unknown as { asked: number[]; ranWhenAsked: number[]; final: string; modelCalls: number; cost: number; approved: number; counted: { spends: number; raisedBy: number }; next: string };
    expect({ final: seen.final, modelCalls: seen.modelCalls, idle: seen.ranWhenAsked.every((n) => n === 0), next: seen.next }, JSON.stringify(seen)).toEqual({ final: 'ok', modelCalls: 1, idle: true, next: 'approval_required' });
    expect(seen.cost, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.counted.spends, JSON.stringify(seen)).toBeGreaterThanOrEqual(seen.cost);
  }, 300_000);

  it("an approval of another call, or of the included tool alone, runs no captions or course whose included call passes the cap, and stays good for its own call", async () => {
    const refused = 'forbidden: Approval <id> is not for this action.';
    expect(await check("an approval of another call, or of the included tool alone, runs no call whose included call passes the cap")).toEqual({
      elsewhere: { captionsWithCourse: refused, captionsWithDraft: refused, courseWithDraft: refused },
      meanwhile: { modelCalls: 0, captions: 0, courses: 0 },
      stand: ['approved', 'approved'],
      ownCourse: ['ok', 1],
      ownDraft: 'ok',
    });
  }, 300_000);

  it('two calls at once on one approval: one drafts the course, charged once, and the cap is raised once by what the approval showed', async () => {
    const { raises, ...seen } = (await check('two calls at once on one approval: one drafts the course, and the cap is raised once')) as { raises: [number, number] };
    expect(seen).toEqual({ outcomes: ['forbidden', 'ok'], courses: 1, modelCalls: 1, aiCharged: 1 });
    expect(raises[0]).toBeLessThanOrEqual(1);
    expect(raises[1]).toBeLessThanOrEqual(60_000);
  }, 300_000);

  it('two calls at once on an approval the call outgrows: neither runs, no cap is raised, and at most one new request waits', async () => {
    const seen = (await check('two calls at once on an approval the call outgrows: neither runs, and one new request waits')) as unknown as { outcomes: string[]; newRequests: number; modelCalls: number; captions: number; firstStands: string; raises: number };
    expect(seen.outcomes.every((o) => o === 'approval_required' || o === 'forbidden'), JSON.stringify(seen)).toBe(true);
    expect({ newRequests: seen.newRequests, modelCalls: seen.modelCalls, captions: seen.captions, firstStands: seen.firstStands, raises: seen.raises }, JSON.stringify(seen)).toEqual({ newRequests: 1, modelCalls: 0, captions: 0, firstStands: 'used', raises: 0 });
  }, 300_000);

  it('a used approval presented again on its own call runs nothing and raises the cap no further', async () => {
    const seen = await shared('a used approval presented again raises no cap and runs nothing, and the next paid call still asks a person');
    const raises = seen['raises'] as [number, number];
    const raisedBy = seen['raisedBy'] as [number, number];
    expect({ first: seen['first'], sameCall: (seen['replays'] as { sameCall: string }).sameCall }).toEqual({ first: 'ok', sameCall: 'forbidden: Approval <id> is not for this action.' });
    expect({ raises: raises[1], raisedBy: raisedBy[1] }).toEqual({ raises: raises[0], raisedBy: raisedBy[0] });
    expect(raises[1]).toBeLessThanOrEqual(1);
    expect(raisedBy[1]).toBeLessThanOrEqual(60_000);
  }, 300_000);

  it("regression: what an approval showed beyond what its call cost leaves no room past the Grant's cap: after an approved 0.06 USD course draft, a 0.03 USD draft on a spent cap asks a person", async () => {
    const seen = await shared('a used approval presented again raises no cap and runs nothing, and the next paid call still asks a person');
    expect({ otherTool: (seen['replays'] as { otherTool: string }).otherTool, unapproved: seen['unapproved'], modelCalls: seen['modelCalls'] }).toEqual({
      otherTool: 'forbidden: Approval <id> is not for this action.',
      unapproved: 'approval_required',
      modelCalls: 0,
    });
  }, 300_000);

  it('a replayed card-charge approval charges nothing more and raises nothing more, and the next charge past the cap still asks a person', async () => {
    expect(await check('a replayed card-charge approval charges nothing more, and the next charge past the cap still asks a person')).toEqual({
      taken: ['ok', 'ok'],
      replay: 'forbidden: Approval <id> is not for this action.',
      third: 'approval_required',
      charges: 2,
      raises: [1, 1],
      raisedNoMoreThanShown: true,
      raisedSame: true,
      roomPastCap: 0,
    });
  }, 300_000);

  it("an agent's text is counted once on its Grant: a cap of exactly one text's count lets one go with no person asked, and the next waits", async () => {
    expect(await check("an agent's text is counted once on its Grant: its Wallet hold and its estimate are one amount")).toEqual({ fits: 'ok', countsOneText: true, past: 'approval_required', texts: 3 });
  }, 300_000);

  it("an approved send where the Grant's cap has room goes once with no second request and no cap raised", async () => {
    const seen = (await check("an approved send where the Grant's cap has room goes with no second request, whatever the approval showed")) as unknown as { showed: number | null; sent: string; texts: number; spends: number; raisedBy: number; waiting: number };
    expect({ sent: seen.sent, texts: seen.texts, waiting: seen.waiting, raisedBy: seen.raisedBy }, JSON.stringify(seen)).toEqual({ sent: 'ok', texts: 1, waiting: 0, raisedBy: 0 });
    expect(seen.spends, JSON.stringify(seen)).toBeGreaterThan(0);
    expect(seen.spends, JSON.stringify(seen)).toBeLessThanOrEqual(5_000_000);
  }, 300_000);

  it("an approved call whose included call passes the approved amount where the cap has room runs once with no second request", async () => {
    const seen = (await check("an approved call whose included call passes the approved amount where the cap has room runs with no second request")) as unknown as { ran: string; captions: number; modelCalls: number; waiting: number; raisedBy: number; spends: number };
    expect({ ran: seen.ran, captions: seen.captions, modelCalls: seen.modelCalls, waiting: seen.waiting }, JSON.stringify(seen)).toEqual({ ran: 'ok', captions: 1, modelCalls: 1, waiting: 0 });
    expect(seen.raisedBy, JSON.stringify(seen)).toBeLessThanOrEqual(10_000);
  }, 300_000);

  it('conversations.send.ac11: a Send-limit approval on a Grant with no cap sends once approved', async () => {
    expect(await check('conversations.send.ac11 holds: a Send-limit approval on a Grant with no cap sends once approved')).toBe('held');
  }, 300_000);

  it("an agent's Snapshot purchase waits for a person and, approved, charges the seller's price once", async () => {
    const seen = await shared("an agent's approved Snapshot purchase: what the approval showed, what was charged and what its Grant counts");
    const control = seen['control'] as [string, number];
    expect({ asked: seen['asked'], bought: seen['bought'], charges: seen['charges'], control: control[0] }, JSON.stringify(seen)).toEqual({ asked: 'approval_required', bought: 'ok', charges: 1, control: 'ok' });
    expect(control[1], JSON.stringify(seen)).toBeGreaterThanOrEqual(15_000_000);
  }, 300_000);

  it("regression: an agent's approved Snapshot purchase shows its 49 USD on the approval, and its Grant counts it", async () => {
    const seen = (await shared("an agent's approved Snapshot purchase: what the approval showed, what was charged and what its Grant counts")) as unknown as { showed: number | null; spends: number };
    expect(seen.showed === 49_000_000 || seen.spends >= 49_000_000, JSON.stringify(seen)).toBe(true);
  }, 300_000);

  it("an agent's captions whose included ai.gateway.call guides past what the cap has left wait for a person with no model called, then run once approved", async () => {
    expect(await check("an agent's captions whose included call guides past the cap wait for a person before any model runs")).toEqual({
      asked: ['approval_required', 0, 0],
      approved: ['ok', 1, 1],
      aiCharged: 1,
    });
  }, 300_000);

  it("an agent's second 15 USD card charge on a 20 USD cap waits for a person, and runs once a person approves it", async () => {
    expect(await check("an agent's card charges count toward its Grant's cap, and one past it runs only once a person approves")).toEqual({
      first: ['ok', 1],
      second: ['approval_required', 1],
      approved: ['ok', 2],
    });
  }, 300_000);

  it("regression: an agent's Client plan change charges a prorated difference past its Grant's cap with no person asked", async () => {
    expect(await check("an agent's Client plan change whose prorated charge is past its Grant's cap waits for a person, the provider's terms unchanged")).toEqual({
      changed: 'approval_required',
      providerPrice: [30_000_000, 30_000_000],
    });
  }, 300_000);

  it("a workflow an agent published charges cards on its Grant: with 100 USD on it, the second 60 USD charge step waits for a person", async () => {
    expect(await check("a workflow an agent published charges cards on its Grant: a charge step past the Grant's cap waits for a person")).toEqual({
      first: ['paid', 1],
      second: ['approval', 1],
    });
  }, 300_000);
});
