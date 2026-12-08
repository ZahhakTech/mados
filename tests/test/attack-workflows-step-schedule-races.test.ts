// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac } from 'node:crypto';
import { newId } from '@mados/shared';
import { describe, expect, it } from 'vitest';
import { type Outcome } from '../src/index.ts';
import { settledDeadlocks as deadlocksSettled } from './attack-deadlocks.ts';
import { code, entryOf, ok, rest } from './attack-records.ts';
import { key, said, type Step } from './attack-workflows.ts';
import {
  burst,
  byHand,
  call,
  deadlocks,
  deadlocksSince,
  engineDoes,
  enrollmentsOn,
  goes,
  GONE,
  h,
  holding,
  internals,
  LONG,
  MINUTE,
  offsets,
  opportunity,
  outcomesAt,
  owner,
  pause,
  person,
  queuedOn,
  read,
  rested,
  resting,
  ROUNDS,
  type Send,
  settled,
  type StepEnrollment,
  TAG,
  tally,
  thenRests,
  totals,
  waitingAtFirst,
  workflow,
} from './attack-workflows-enrol-races.ts';
const ADMIN = 'Acme Admin';

async function settledDeadlocksSince(before: number): Promise<number> {
  return (await deadlocksSettled(h)) - before;
}

const moveTo = (id: string, stepId: string): Send => () => owner().call('workflows.enrollments.move', { id, stepId });

describe('an invoice step (payments.invoices.create nested in the step) as its Contact is merged into another', () => {
  const FAKE_SECRET = 'whsec_fake_provider_for_tests_only';
  let ready: Promise<void> | null = null;
  function acmeTakesPayments(): Promise<void> {
    ready ??= (async () => {
      const admin = rest(h, ADMIN);
      const listed = ok<{ accounts: { canTakePayments: boolean }[] }>(await admin.call('payments.accounts.list', {}), "listing Acme's Payment accounts");
      if (listed.accounts.some((a) => a.canTakePayments)) return;
      const { account } = ok<{ account: { id: string } }>(await admin.call('payments.accounts.connect', { provider: 'fake' }), "connecting Acme's Payment account");
      const payload = JSON.stringify({ id: `evt_${newId()}`, type: 'account.updated', data: { requirements: [], ready: true, lossesCarriedBy: 'provider' } });
      const signature = createHmac('sha256', FAKE_SECRET).update(payload).digest('hex');
      ok(await h.anonymous('Harbor Digital').driver('rest').call('payments.events.receive', { provider: 'fake', paymentAccountId: account.id, payload, signature }), "the provider's account.updated");
    })();
    return ready;
  }

  let productId: string | null = null;
  async function invoicing(): Promise<{ workflowId: string; invoiceStep: string; last: string }> {
    const usd = (units: number) => ({ amountMicros: units * 1_000_000, currency: 'USD' });
    await acmeTakesPayments();
    productId ??= ok<{ id: string }>(await rest(h, ADMIN).call('payments.products.create', { name: `Hygiene visit ${TAG}`, prices: [{ amount: usd(120) }] }), 'adding the hygiene visit').id;
    const invoice: Step = { id: key('invoice'), kind: 'invoice', document: 'invoice', items: [{ productId, name: 'Hygiene visit', unitPrice: usd(120), quantity: 1 }], dueInDays: 7, channels: ['email'] };
    const last = resting(30);
    const workflowId = await workflow([resting(2), invoice, last]);
    return { workflowId, invoiceStep: invoice.id, last: last.id };
  }

  async function invoicesFor(names: Readonly<Record<string, string>>): Promise<string[]> {
    const { rows } = await h.pools.admin.query<{ contact_id: string }>("SELECT contact_id FROM payments.invoices WHERE contact_id = ANY ($1::uuid[]) AND kind = 'invoice' AND deleted_at IS NULL", [Object.keys(names)]);
    return rows.map((r) => names[r.contact_id] ?? r.contact_id).sort();
  }

  async function leftByStep(e: StepEnrollment, invoiceStep: string, last: string, names: Readonly<Record<string, string>>) {
    return {
      invoices: await invoicesFor(names),
      on: e.record === null ? null : (names[e.record.id] ?? e.record.id),
      status: e.status,
      at: e.currentStepId === last ? 'the month wait' : e.currentStepId,
      invoiceStep: e.log.filter((l) => l.stepId === invoiceStep).map((l) => l.outcome),
    };
  }
  const LEFT = { invoices: ['kept'], on: 'kept', status: 'active', at: 'the month wait', invoiceStep: ['done'] };

  const reasons = (e: StepEnrollment, invoiceStep: string) => e.log.filter((l) => l.stepId === invoiceStep).map((l) => `${l.outcome}: ${l.reason ?? ''}`.slice(0, 200));

  it('fired at once: one invoice and the Enrollment going on, both for the kept Contact, the step done once (deadlocks counted)', async () => {
    const flow = await invoicing();
    const mark = h.unexpectedErrors.length;
    const seen: unknown[] = [];
    {
      const alone = await person();
      const id = await waitingAtFirst(flow.workflowId, alone);
      ok(await moveTo(id, flow.invoiceStep)(), 'moving the Enrollment on to the invoice step');
      const e = await rested(id, flow.last);
      seen.push({ alone: reasons(e, flow.invoiceStep) });
      expect({ alone: await leftByStep(e, flow.invoiceStep, flow.last, { [alone]: 'kept' }), why: reasons(e, flow.invoiceStep) }).toEqual({ alone: LEFT, why: [expect.stringMatching(/^done/)] });
    }
    const before = await deadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const who = await person();
      const keep = await person();
      const names = { [who]: 'gone', [keep]: 'kept' };
      const id = await waitingAtFirst(flow.workflowId, who);
      const go = await goes('merged', who, keep);
      const offset = [0, 25, 60][round] ?? 0;
      const [moved, merged] = await burst('an invoice step against a merge of its Contact', [call('the step', moveTo(id, flow.invoiceStep)), call('contacts.merge.apply', go, offset)]);
      expect({ moved: code(moved as Outcome), merged: code(merged as Outcome) }, `${said(moved as Outcome)} / ${said(merged as Outcome)}`).toEqual({ moved: 'ok', merged: 'ok' });
      const e = await rested(id, flow.last);
      const left = await leftByStep(e, flow.invoiceStep, flow.last, names);
      seen.push({ ...left, why: reasons(e, flow.invoiceStep) });
      expect({ round, ...left }).toEqual({ round, ...LEFT });
    }
    tally.natural['an invoice step against a merge, fired at once'] = JSON.stringify({ seen, deadlocks: await settledDeadlocksSince(before) });
    expect(internals(mark)).toEqual([]);
  }, LONG);

  it('driven both ways: a step queued ahead of the merge, and a merge queued ahead of the step: one invoice and the Enrollment going on, both for the kept Contact, the step done once', async () => {
    const flow = await invoicing();
    const mark = h.unexpectedErrors.length;
    const seen: Record<string, unknown> = {};
    for (const order of ['the step first', 'the merge first'] as const) {
      const who = await person();
      const keep = await person();
      const names = { [who]: 'gone', [keep]: 'kept' };
      const id = await waitingAtFirst(flow.workflowId, who);
      const step = call('the step', moveTo(id, flow.invoiceStep));
      const merge = call('contacts.merge.apply', await goes('merged', who, keep));
      const before = await deadlocks();
      const met = order === 'the step first' ? await queuedOn(who, step, merge) : await queuedOn(who, merge, step);
      const e = await rested(id, flow.last);
      const left = await leftByStep(e, flow.invoiceStep, flow.last, names);
      const broken = await settledDeadlocksSince(before);
      seen[order] = { queued: met.queued, deadlocks: broken, left, why: reasons(e, flow.invoiceStep) };
      expect({ order, queued: met.queued, first: code(met.first), second: code(met.second), ...left }).toEqual({ order, queued: true, first: 'ok', second: 'ok', ...LEFT });
      if (order === 'the step first') expect({ order, deadlocks: broken }).toEqual({ order, deadlocks: 0 });
    }
    tally.natural['an invoice step against a merge, driven'] = JSON.stringify(seen);
    expect(internals(mark)).toEqual([]);
  }, LONG);

  it('regression: driven: a merge queued ahead of an invoice step on its Contact: both answered, no deadlock broken', async () => {
    const flow = await invoicing();
    const who = await person();
    const keep = await person();
    const id = await waitingAtFirst(flow.workflowId, who);
    const merge = call('contacts.merge.apply', await goes('merged', who, keep));
    const before = await deadlocks();
    const met = await queuedOn(who, merge, call('the step', moveTo(id, flow.invoiceStep)));
    await rested(id, flow.last);
    const broken = await settledDeadlocksSince(before);
    tally.natural['a merge queued ahead of an invoice step'] = JSON.stringify({ queued: met.queued, deadlocks: broken });
    expect({ queued: met.queued, merged: code(met.first), deadlocks: broken }).toEqual({ queued: true, merged: 'ok', deadlocks: 0 });
  }, LONG);
});

describe('an add-to-workflow step (workflows.enrol nested in the step) as its Contact is merged into another', () => {
  async function adding(): Promise<{ target: string; workflowId: string; addStep: string; last: string }> {
    const target = await byHand();
    const add: Step = { id: key('add'), kind: 'workflow', action: 'add', workflowIds: [target] };
    const last = resting(30);
    const workflowId = await workflow([resting(2), add, last]);
    return { target, workflowId, addStep: add.id, last: last.id };
  }

  async function leftByAdding(e: StepEnrollment, flow: { target: string; workflowId: string; addStep: string; last: string }, names: Readonly<Record<string, string>>) {
    return {
      added: await enrollmentsOn(flow.target, names),
      adding: await enrollmentsOn(flow.workflowId, names),
      at: e.currentStepId === flow.last ? 'the month wait' : e.currentStepId,
      addStep: e.log.filter((l) => l.stepId === flow.addStep).map((l) => l.outcome),
    };
  }
  const LEFT = { added: ['kept:active'], adding: ['kept:active'], at: 'the month wait', addStep: ['done'] };

  it('fired at once and driven both ways: the step lands, or gives way and lands on the engine\'s next try, once, on the kept Contact; nothing names the Contact merged away (deadlocks counted)', async () => {
    const flow = await adding();
    const mark = h.unexpectedErrors.length;
    const seen: Record<string, unknown> = {};
    {
      const alone = await person();
      const id = await waitingAtFirst(flow.workflowId, alone);
      ok(await moveTo(id, flow.addStep)(), 'moving the Enrollment on to the add step');
      expect(await leftByAdding(await rested(id, flow.last), flow, { [alone]: 'kept' })).toEqual(LEFT);
    }
    let before = await deadlocks();
    for (let round = 0; round < ROUNDS; round++) {
      const who = await person();
      const keep = await person();
      const names = { [who]: 'gone', [keep]: 'kept' };
      const id = await waitingAtFirst(flow.workflowId, who);
      const go = await goes('merged', who, keep);
      const offset = [0, 25, 60][round] ?? 0;
      const [moved, merged] = await burst('an add step against a merge of its Contact', [call('the step', moveTo(id, flow.addStep)), call('contacts.merge.apply', go, offset)]);
      expect({ moved: code(moved as Outcome), merged: code(merged as Outcome) }, `${said(moved as Outcome)} / ${said(merged as Outcome)}`).toEqual({ moved: 'ok', merged: 'ok' });
      const left = await leftByAdding(await rested(id, flow.last), flow, names);
      seen[`fired at once, round ${round}`] = left;
      expect({ round, ...left }).toEqual({ round, ...LEFT });
    }
    seen['deadlocks fired at once'] = await settledDeadlocksSince(before);
    for (const order of ['the step first', 'the merge first'] as const) {
      const who = await person();
      const keep = await person();
      const names = { [who]: 'gone', [keep]: 'kept' };
      const id = await waitingAtFirst(flow.workflowId, who);
      const step = call('the step', moveTo(id, flow.addStep));
      const merge = call('contacts.merge.apply', await goes('merged', who, keep));
      before = await deadlocks();
      const met = order === 'the step first' ? await queuedOn(who, step, merge) : await queuedOn(who, merge, step);
      const left = await leftByAdding(await rested(id, flow.last), flow, names);
      const broken = await settledDeadlocksSince(before);
      seen[order] = { queued: met.queued, deadlocks: broken, left };
      expect({ order, queued: met.queued, first: code(met.first), second: code(met.second), ...left }).toEqual({ order, queued: true, first: 'ok', second: 'ok', ...LEFT });
      if (order === 'the step first') expect({ order, deadlocks: broken }).toEqual({ order, deadlocks: 0 });
    }
    tally.natural['an add step against a merge'] = JSON.stringify(seen);
    expect(internals(mark)).toEqual([]);
  }, LONG);

  it('regression: driven: a merge queued ahead of an add-to-workflow step on its Contact: both answered, no deadlock broken', async () => {
    const flow = await adding();
    const who = await person();
    const keep = await person();
    const id = await waitingAtFirst(flow.workflowId, who);
    const merge = call('contacts.merge.apply', await goes('merged', who, keep));
    const before = await deadlocks();
    const met = await queuedOn(who, merge, call('the step', moveTo(id, flow.addStep)));
    await rested(id, flow.last);
    const broken = await settledDeadlocksSince(before);
    tally.natural['a merge queued ahead of an add step'] = JSON.stringify({ queued: met.queued, deadlocks: broken });
    expect({ queued: met.queued, merged: code(met.first), deadlocks: broken }).toEqual({ queued: true, merged: 'ok', deadlocks: 0 });
  }, LONG);
});

async function nearlyDue(): Promise<void> {
  await h.clock.advance(5 * MINUTE - 20_000);
}

const dueNow: Send = engineDoes(() => h.clock.advance(40_000));

async function pendingOf(enrollmentId: string): Promise<string> {
  const row = (await h.pools.migrator.query<{ row: string }>("SELECT concat_ws(' ', coalesce(record_id::text, 'no-record'), state, run_at) AS row FROM engine.pending WHERE enrollment_id = $1", [enrollmentId])).rows[0];
  if (row) return row.row;
  const seen = await h.pools.migrator
    .query<{ row: string }>("SELECT 'none; in engine.enrollments: ' || row_to_json(e)::text AS row FROM engine.enrollments e WHERE id = $1", [enrollmentId])
    .then((r) => r.rows[0]?.row ?? 'none', (error: unknown) => `none (${String(error)})`);
  return seen.slice(0, 600);
}

async function pendingRecord(enrollmentId: string, names: Readonly<Record<string, string>>): Promise<string> {
  const id = (await pendingOf(enrollmentId)).split(' ')[0] ?? 'none';
  return names[id] ?? id;
}

describe("steps of one claim on one Contact: two workflows' steps changing her, and an Opportunity's run beside her own run as she is merged", () => {
  it("two workflows' steps changing one Contact, claimed in one pass (each workflow's in a transaction of its own), once as they come and twice driven so both wait on her: both land, once each, no deadlock broken", async () => {
    const setting = (field: string, value: string): Step => ({ id: key('set'), kind: 'update', changes: [{ field, op: 'set', value }] });
    const city = await thenRests(setting('city', 'Harbourside'));
    const firm = await thenRests(setting('companyName', 'Harbourside Logistics'));
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const seen: unknown[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const who = await person();
      const runs = [await waitingAtFirst(city.workflowId, who), await waitingAtFirst(firm.workflowId, who)];
      await nearlyDue();
      let queued: boolean | null = null;
      if (round === 0) await dueNow();
      else {
        const sent = await holding(who, async (behind) => {
          const moving = dueNow();
          return { moving, queued: await behind(2) };
        });
        queued = sent.queued;
        await sent.moving;
      }
      const [a, b] = [await rested(runs[0] ?? '', city.last), await rested(runs[1] ?? '', firm.last)];
      const got = ok<{ city?: string | null; companyName?: string | null }>(await owner().call('contacts.get', { id: who }), 'reading her');
      const left = { queued, city: outcomesAt(a, city.stepId), firm: outcomesAt(b, firm.stepId), resting: [a.currentStepId === city.last, b.currentStepId === firm.last], fields: [got.city ?? null, got.companyName ?? null] };
      seen.push(left);
      expect({ round, ...left }).toEqual({ round, queued: round === 0 ? null : true, city: ['done'], firm: ['done'], resting: [true, true], fields: ['Harbourside', 'Harbourside Logistics'] });
    }
    tally.natural["two workflows' steps on one Contact"] = JSON.stringify(seen);
    expect({ deadlocks: await settledDeadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  const reviewing = () => thenRests({ id: key('review'), kind: 'note', body: 'Plan reviewed for {{contact.id}}' });
  const contactOfPlan = async (id: string) => ok<{ contactId: string | null }>(await owner().call('opportunities.get', { id }), 'reading the treatment plan').contactId;
  async function reviewsBy(workflowId: string, names: Readonly<Record<string, string>>): Promise<string[]> {
    const { rows } = await h.pools.admin.query<{ body: string }>("SELECT body FROM record_notes WHERE created_by_kind = 'workflow' AND created_by_id = $1 AND deleted_at IS NULL", [workflowId]);
    return rows.map((r) => Object.entries(names).reduce((body, [id, name]) => body.replace(id, name), r.body)).sort();
  }

  async function planAndContact(order: 'the claim first' | 'the merge first', older: boolean) {
    const flow = await reviewing();
    const first = older ? await person() : null;
    const plan = first === null ? null : await opportunity(first);
    const who = await person();
    const keep = await person();
    const planId = plan ?? (await opportunity(who));
    if (plan !== null) ok(await owner().call('opportunities.update', { id: plan, contactId: who }), 'the treatment plan moved to her');
    const runs = { contact: await waitingAtFirst(flow.workflowId, who), plan: await waitingAtFirst(flow.workflowId, planId) };
    const before = await deadlocks();
    await nearlyDue();
    const merge = call('contacts.merge.apply', await goes('merged', who, keep));
    const claim = call('the claim', dueNow);
    const met = order === 'the claim first' ? await queuedOn(who, claim, merge) : await queuedOn(who, merge, claim);
    const contactRun = await rested(runs.contact, flow.last);
    const planRun = await rested(runs.plan, flow.last);
    const names = { [who]: 'gone', [keep]: 'kept', [planId]: 'plan' };
    const left = {
      queued: met.queued,
      merged: code(order === 'the claim first' ? met.second : met.first),
      planOlder: planId < who,
      contactRun: { on: names[contactRun.record?.id ?? ''] ?? contactRun.record?.id, engine: await pendingRecord(runs.contact, names), review: outcomesAt(contactRun, flow.stepId), resting: contactRun.currentStepId === flow.last },
      planRun: { on: names[planRun.record?.id ?? ''] ?? planRun.record?.id, engine: await pendingRecord(runs.plan, names), planContact: names[(await contactOfPlan(planId)) ?? ''] ?? null, review: outcomesAt(planRun, flow.stepId), resting: planRun.currentStepId === flow.last },
      reviews: await reviewsBy(flow.workflowId, names),
      deadlocks: await settledDeadlocksSince(before),
    };
    const undone = await owner().call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', who) });
    await settled();
    const back = { undone: code(undone), on: names[(await read(runs.contact)).record?.id ?? ''] ?? null, engine: await pendingRecord(runs.contact, names) };
    const engine = { contact: await pendingOf(runs.contact), plan: await pendingOf(runs.plan) };
    return { left, back, said: `${JSON.stringify({ left, back, engine, ids: names, runs })} ## undo: ${said(undone).slice(0, 300)}` };
  }

  const planLeft = (order: 'the claim first' | 'the merge first', older: boolean) => {
    const named = order === 'the claim first' ? 'gone' : 'kept';
    return {
      queued: true,
      merged: 'ok',
      planOlder: older,
      contactRun: { on: 'kept', engine: 'kept', review: ['done'], resting: true },
      planRun: { on: 'plan', engine: 'plan', planContact: 'kept', review: ['done'], resting: true },
      reviews: [`Plan reviewed for ${named}`, `Plan reviewed for ${named}`],
      deadlocks: 0,
    };
  };
  const BACK = { undone: 'ok', on: 'gone', engine: 'gone' };

  it("an Opportunity's run and its Contact's run in one claim, driven both ways against her merge: no deadlock broken, both follow the kept Contact (the engine's copy of her run too, migration 0044), each step once; the merge undone takes her run back, in the engine too", async () => {
    const mark = h.unexpectedErrors.length;
    const seen: Record<string, unknown> = {};
    for (const order of ['the claim first', 'the merge first'] as const) {
      const out = await planAndContact(order, false);
      seen[order] = out;
      expect({ order, ...out.left, back: out.back }, out.said).toEqual({ order, ...planLeft(order, false), back: BACK });
    }
    tally.natural["an Opportunity's run and its Contact's run against her merge"] = JSON.stringify(seen);
    expect(internals(mark)).toEqual([]);
  }, LONG);

  async function ownersInStep<T>(fn: () => Promise<T>): Promise<T> {
    ok(await owner().call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners in step');
    try {
      return await fn();
    } finally {
      ok(await owner().call('opportunities.settings.update', { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners back to the default');
    }
  }

  it("the same with owners kept in step (a merge locks the Contacts' Opportunities with them, by id) and the Opportunity made before its Contact, the merge first: no deadlock broken, both follow the kept Contact", async () => {
    const mark = h.unexpectedErrors.length;
    const out = await ownersInStep(() => planAndContact('the merge first', true));
    tally.natural["an older Opportunity's run and its Contact's run against her merge, owners in step, the merge first"] = JSON.stringify(out);
    expect({ order: 'the merge first', ...out.left, back: out.back }, out.said).toEqual({ order: 'the merge first', ...planLeft('the merge first', true), back: BACK });
    expect(internals(mark)).toEqual([]);
  }, LONG);

  it("regression: the same with owners kept in step and the Opportunity made before its Contact, the claim first: no deadlock broken, both follow the kept Contact", async () => {
    const mark = h.unexpectedErrors.length;
    const out = await ownersInStep(() => planAndContact('the claim first', true));
    tally.natural["an older Opportunity's run and its Contact's run against her merge, owners in step, the claim first"] = JSON.stringify(out);
    expect({ order: 'the claim first', ...out.left, back: out.back }, out.said).toEqual({ order: 'the claim first', ...planLeft('the claim first', true), back: BACK });
    expect(internals(mark)).toEqual([]);
  }, LONG);
});

async function scheduled(listTag: string, every: 'once' | 'daily' = 'once'): Promise<{ workflowId: string; ready: () => Promise<void>; due: Send; done: () => Promise<void> }> {
  const list = ok<{ id: string }>(await owner().call('records.smart-lists.save', { name: `Recall due ${listTag}`, kind: 'contact', filter: { field: 'tags', op: 'is', value: listTag } }), 'saving the recall list').id;
  const at = Math.ceil((h.clock.now() + 5 * MINUTE) / MINUTE) * MINUTE;
  const first = resting(30);
  const day = every === 'once' ? { date: new Date(at).toISOString().slice(0, 10) } : {};
  const workflowId = await workflow([first], [{ id: key('t'), kind: 'schedule', options: { every, ...day, at: new Date(at).toISOString().slice(11, 16), smartListId: list }, filter: null, start: first.id }], { timeZone: 'UTC' });
  return {
    workflowId,
    ready: async () => {
      const gap = at - 5_000 - h.clock.now();
      if (gap > 0) await h.clock.advance(gap);
    },
    due: engineDoes(() => h.clock.advance(Math.max(1_000, at - h.clock.now() + 5_000))),
    done: async () => {
      ok(await owner().call('workflows.unpublish', { id: workflowId }), 'unpublishing the schedule');
      await settled();
    },
  };
}

let lists = 0;
const listTag = () => `recall-${TAG}-list${++lists}`;

const startFailures = (mark: number) => internals(mark).filter((line) => line.includes('workflows.timed.fire'));

describe("a schedule's start as a Contact on its list is merged away, moved to the trash or erased", () => {
  it('one after the other, then fired at once: never an Enrollment going on for a merged-away Contact, never two for the kept one', async () => {
    const seen: Record<string, unknown> = {};
    {
      const tag = listTag();
      const who = await person([tag]);
      const keep = await person();
      const s = await scheduled(tag);
      const go = await goes('merged', who, keep);
      await s.due();
      ok(await go(), 'merging');
      const startedFirst = await enrollmentsOn(s.workflowId, { [who]: 'gone', [keep]: 'kept' });
      await s.done();
      const tag2 = listTag();
      const who2 = await person([tag2]);
      const keep2 = await person();
      const s2 = await scheduled(tag2);
      ok(await (await goes('merged', who2, keep2))(), 'merging');
      await s2.due();
      const mergedFirst = await enrollmentsOn(s2.workflowId, { [who2]: 'gone', [keep2]: 'kept' });
      await s2.done();
      seen['one after the other'] = { startedFirst, mergedFirst };
      expect({ startedFirst, mergedFirst }).toEqual({ startedFirst: ['kept:active'], mergedFirst: ['kept:active'] });
      const tag3 = listTag();
      const who3 = await person([tag3]);
      const s3 = await scheduled(tag3);
      const before3 = h.unexpectedErrors.length;
      ok(await owner().call('contacts.delete', { id: who3 }), 'to the trash');
      await s3.due();
      seen['moved to the trash, then the start: failures inside'] = startFailures(before3).length;
      await s3.done();
    }
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    for (const gone of GONE) {
      for (let round = 0; round < 2; round++) {
        const tag = listTag();
        const who = await person([tag]);
        const keep = await person();
        const s = await scheduled(tag);
        const go = await goes(gone, who, keep);
        await s.ready();
        const [a, b] = offsets(round + 1);
        const [, went] = await burst(`a start against ${gone}`, [call('the start', s.due, a), call(gone, go, b)]);
        expect(code(went as Outcome), said(went as Outcome)).toBe('ok');
        await settled();
        const after = await enrollmentsOn(s.workflowId, { [who]: 'gone', [keep]: 'kept' });
        await s.done();
        seen[`fired at once, ${gone}, round ${round}`] = after;
        expect(gone === 'merged' ? [['kept:active'], []] : [[gone === 'trashed' ? 'gone:active' : 'gone:ended/Contact erased'], []], `${gone}, round ${round}`).toContainEqual(after);
      }
    }
    seen['starts that failed inside'] = startFailures(mark).length;
    tally.natural['a start'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark).filter((line) => !line.includes('workflows.timed.fire')) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it('driven: a start queued ahead of a merge enrols the Contact, and the merge carries the Enrollment to the kept Contact', async () => {
    const mark = h.unexpectedErrors.length;
    const before = await deadlocks();
    const tag = listTag();
    const who = await person([tag]);
    const keep = await person();
    const s = await scheduled(tag);
    const merge = await goes('merged', who, keep);
    await s.ready();
    const met = await queuedOn(who, call('the start', s.due), call('contacts.merge.apply', merge));
    const after = await enrollmentsOn(s.workflowId, { [who]: 'gone', [keep]: 'kept' });
    await s.done();
    expect({ queued: met.queued, merged: code(met.second), after }).toEqual({ queued: true, merged: 'ok', after: ['kept:active'] });
    expect({ deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({ deadlocks: 0, internals: [] });
  }, LONG);

  it("regression: driven: a merge queued ahead of a schedule's start: that start ends cleanly and enrols the kept Contact (on the list once the merge ends) itself, not only a later try after failing inside", async () => {
    const mark = h.unexpectedErrors.length;
    const tag = listTag();
    const who = await person([tag]);
    const keep = await person();
    const s = await scheduled(tag);
    try {
      const merge = await goes('merged', who, keep);
      await s.ready();
      const met = await queuedOn(who, call('contacts.merge.apply', merge), call('the start', s.due));
      const at = await enrollmentsOn(s.workflowId, { [who]: 'gone', [keep]: 'kept' });
      const failures = startFailures(mark);
      for (let i = 0; i < 4; i++) {
        await pause(1500);
        await settled();
      }
      const later = await enrollmentsOn(s.workflowId, { [who]: 'gone', [keep]: 'kept' });
      tally.natural['a merge queued ahead of a start'] = JSON.stringify({ queued: met.queued, merged: code(met.first), at, later, failures, triedAgain: startFailures(mark).length });
      expect({ queued: met.queued, merged: code(met.first), after: at, failures }).toEqual({ queued: true, merged: 'ok', after: ['kept:active'], failures: [] });
    } finally {
      await s.done();
    }
  }, LONG);

  it("regression: driven: a move to the trash queued ahead of a schedule's start: that start, finding no one left on its list, ends cleanly, enrolling no one", async () => {
    const mark = h.unexpectedErrors.length;
    const tag = listTag();
    const who = await person([tag]);
    const keep = await person();
    const s = await scheduled(tag);
    try {
      const trash = await goes('trashed', who, keep);
      await s.ready();
      const met = await queuedOn(who, call('contacts.delete', trash), call('the start', s.due));
      await settled();
      const after = await enrollmentsOn(s.workflowId, { [who]: 'gone' });
      tally.natural['a move to the trash queued ahead of a start'] = JSON.stringify({ queued: met.queued, trashed: code(met.first), after, failures: startFailures(mark).length });
      expect({ queued: met.queued, trashed: code(met.first), after, failures: startFailures(mark) }).toEqual({ queued: true, trashed: 'ok', after: [], failures: [] });
    } finally {
      await s.done();
    }
  }, LONG);

  it("driven: a merge queued ahead of a schedule's start whose list holds both Contacts: that start enrols the kept Contact once, none for the one merged away, and nothing fails inside or deadlocks", async () => {
    const mark = h.unexpectedErrors.length;
    const tag = listTag();
    const who = await person([tag]);
    const keep = await person([tag]);
    const s = await scheduled(tag);
    try {
      const merge = await goes('merged', who, keep);
      const before = await deadlocks();
      await s.ready();
      const met = await queuedOn(who, call('contacts.merge.apply', merge), call('the start', s.due));
      await settled();
      const after = await enrollmentsOn(s.workflowId, { [who]: 'gone', [keep]: 'kept' });
      tally.natural['a merge queued ahead of a start, both on the list'] = JSON.stringify({ queued: met.queued, merged: code(met.first), after });
      expect({ queued: met.queued, merged: code(met.first), after, failures: startFailures(mark), deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({
        queued: true,
        merged: 'ok',
        after: ['kept:active'],
        failures: [],
        deadlocks: 0,
        internals: [],
      });
    } finally {
      await s.done();
    }
  }, LONG);

  it("driven: a move to the trash queued ahead of a schedule's start whose list holds two Contacts: that start enrols the other once, skips the one in the trash (she is in the trash), and nothing fails inside or deadlocks", async () => {
    const mark = h.unexpectedErrors.length;
    const tag = listTag();
    const gone = await person([tag]);
    const other = await person([tag]);
    const s = await scheduled(tag);
    try {
      const trash = await goes('trashed', gone, gone);
      const before = await deadlocks();
      await s.ready();
      const met = await queuedOn(gone, call('contacts.delete', trash), call('the start', s.due));
      await settled();
      const after = await enrollmentsOn(s.workflowId, { [gone]: 'trashed', [other]: 'other' });
      tally.natural['a move to the trash queued ahead of a start, two on the list'] = JSON.stringify({ queued: met.queued, trashed: code(met.first), after });
      expect({ queued: met.queued, trashed: code(met.first), after, failures: startFailures(mark), deadlocks: await deadlocksSince(before), internals: internals(mark) }).toEqual({
        queued: true,
        trashed: 'ok',
        after: ['other:active'],
        failures: [],
        deadlocks: 0,
        internals: [],
      });
    } finally {
      await s.done();
    }
  }, LONG);

  it("a daily schedule's start over an empty list starts nothing and fails nothing, tried again or not, and keeps its next start: the next day's start enrols a Contact tagged since", async () => {
    const mark = h.unexpectedErrors.length;
    const tag = listTag();
    const s = await scheduled(tag, 'daily');
    try {
      await s.ready();
      await s.due();
      for (let i = 0; i < 3; i++) {
        await pause(1500);
        await settled();
      }
      const empty = { enrolled: (await totals(s.workflowId)).enrolled, failures: startFailures(mark) };
      const ada = await person([tag]);
      await h.clock.advance(24 * 60 * MINUTE);
      await settled();
      const next = await enrollmentsOn(s.workflowId, { [ada]: 'tagged since' });
      tally.natural['a start over an empty list'] = JSON.stringify({ empty, next });
      expect({ empty, next, failures: startFailures(mark), internals: internals(mark) }).toEqual({ empty: { enrolled: 0, failures: [] }, next: ['tagged since:active'], failures: [], internals: [] });
    } finally {
      await s.done();
    }
  }, LONG);
});
