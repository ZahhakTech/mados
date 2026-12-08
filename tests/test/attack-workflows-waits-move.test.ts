// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, asRole, code, entryOf, ok, rest } from './attack-records.ts';
import { key, live, tag, type Step } from './attack-workflows.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund } from './attack-email.ts';

const NOVEMBER_10 = Date.parse('2026-11-10T12:00:00Z');

let h: Harness;
let number: { id: string; number: string };
beforeAll(async () => {
  const booted = Date.now();
  h = await boot({ template: await acceptanceTemplate(), engine: true, now: () => NOVEMBER_10 + (Date.now() - booted) });
  await fund(h, 'Acme');
  number = await connectNumber(h, 'Acme');
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const HOUR = 3_600_000;
const owner = () => rest(h, OWNER);
const BROWSER = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Safari/605.1.15' };

interface Enrollment {
  id: string;
  status: string;
  version: number;
  currentStepId: string | null;
  waitingOn: { kind: string; until: string | null } | null;
  log: { stepId: string | null; outcome: string; branch?: string | null; reason: string | null; messageId?: string | null }[];
}

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}, subAccount = 'Acme'): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  return ok<{ id: string }>(await rest(h, OWNER, subAccount).call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
}

async function tagsOf(id: string): Promise<string[]> {
  return ok<{ tags: { name: string }[] }>(await owner().call('contacts.get', { id }), 'reading the Contact').tags.map((t) => t.name.toLowerCase());
}

async function enrollment(id: string, subAccount = 'Acme'): Promise<Enrollment> {
  return ok<Enrollment>(await rest(h, OWNER, subAccount).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function settle(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null, subAccount = 'Acme'): Promise<Enrollment> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const e = await enrollment(id, subAccount);
    if (until(e)) return e;
  }
  return enrollment(id, subAccount);
}

async function enrol(workflowId: string, recordId: string, subAccount = 'Acme'): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await rest(h, OWNER, subAccount).call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  expect(id, 'guard: an Enrollment was made').toBeTruthy();
  return settle(id as string, undefined, subAccount);
}

const def = (steps: Step[], settings: Record<string, unknown> = {}) => ({ format: 1, triggers: [], steps, settings });
const eventWait = (event: Record<string, unknown>, happened: string, timedOut: string): Step => ({
  id: key('wait'),
  kind: 'wait',
  event,
  branches: [
    { id: 'happened', next: happened },
    { id: 'timed-out', next: timedOut },
  ],
});

describe('until a User replies', () => {
  it("a User's own text to the Contact wakes the wait by its first branch; the Contact's own text before it does not", async () => {
    const yes = tag('user-replied');
    const no = tag('no-user-reply');
    const w = eventWait({ kind: 'user-reply', within: { amount: 2, unit: 'days' } }, yes.id, no.id);
    const wf = await live(h, def([w, yes, no]));
    const cell = phone();
    const ada = await person('Ada', 'Morrow', { phone: cell });
    const e = await enrol(wf.id, ada);
    expect([e.status, e.currentStepId], 'guard: Ada waits for a User').toEqual(['active', w.id]);
    await h.fakes.sms.receive({ from: cell, to: number.number, body: 'Is my cleaning still on Friday?' });
    await h.engine?.settle();
    expect((await enrollment(e.id)).status, "the Contact's own text does not end a wait for a User's reply").toBe('active');
    ok(await rest(h, 'Sam').call('conversations.send', { contactId: ada, channel: 'sms', channelAccountId: number.id, body: 'Yes, Friday at 10:00 still works.' }), "Sam texting Ada back");
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, `Ada goes on (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome, l.branch]))})`).toBe('finished');
    expect(await tagsOf(ada), "she took the User's reply branch").toEqual(['user-replied']);
  });
});

describe('until the Contact clicks a trigger link', () => {
  const linkOf = async () => {
    const out = ok<{ link: { id: string; shortUrl: string } | null }>(await rest(h, 'Sam').call('links.create', { name: `Spring whitening ${key('l')}`, kind: 'trigger', destination: { url: 'https://acme.example/whitening' } }), 'making a trigger link');
    if (!out.link) throw new Error('no link made');
    return out.link;
  };
  const openFor = async (link: { shortUrl: string }, contactId: string) => {
    const text = ok<{ text: string }>(await rest(h, 'Sam').call('links.personalize', { text: `See ${link.shortUrl}`, contactId }), 'personalizing the link').text;
    const url = /https:\/\/\S+/.exec(text)?.[0] ?? '';
    expect(url, 'guard: a personal address').not.toBe('');
    const opened = await h.fetch(url, { method: 'GET', headers: BROWSER });
    expect(opened.status, 'guard: the address opens').toBe(302);
    await h.engine?.settle();
  };

  it('opening her personal address of any trigger link wakes a wait for any link', async () => {
    const yes = tag('clicked');
    const no = tag('not-clicked');
    const w = eventWait({ kind: 'link-click', within: { amount: 2, unit: 'days' } }, yes.id, no.id);
    const wf = await live(h, def([w, yes, no]));
    const bea = await person('Bea', 'Navarro');
    const e = await enrol(wf.id, bea);
    expect([e.status, e.currentStepId], 'guard: Bea waits for a click').toEqual(['active', w.id]);
    await openFor(await linkOf(), bea);
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, `Bea goes on (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome, l.branch]))})`).toBe('finished');
    expect(await tagsOf(bea), 'by the clicked branch').toEqual(['clicked']);
  });

  it('a wait naming one link is not woken by another link, and is woken by its own', async () => {
    const mine = await linkOf();
    const other = await linkOf();
    const yes = tag('clicked-mine');
    const no = tag('not-clicked-mine');
    const w = eventWait({ kind: 'link-click', linkId: mine.id, within: { amount: 2, unit: 'days' } }, yes.id, no.id);
    const wf = await live(h, def([w, yes, no]));
    const cal = await person('Cal', 'Iverson');
    const e = await enrol(wf.id, cal);
    expect([e.status, e.currentStepId], 'guard: Cal waits for a click').toEqual(['active', w.id]);
    await openFor(other, cal);
    expect((await enrollment(e.id)).status, 'another link does not wake it').toBe('active');
    await openFor(mine, cal);
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(await tagsOf(cal), `its own link wakes it (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome, l.branch]))})`).toEqual(['clicked-mine']);
  });
});

describe('until conditions are met', () => {
  it("a filter on a field the publisher's Role hides is never met, however the field changes", async () => {
    const plan = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'contact', name: `Insurance plan ${key('f')}`, type: 'text' }), 'adding a field').key;
    const met = tag('plan-met');
    const notMet = tag('plan-not-met');
    const w: Step = { id: key('wait'), kind: 'wait', conditions: { filter: { field: plan, op: 'is', value: 'Gold' }, within: { amount: 1, unit: 'days' } }, branches: [{ id: 'happened', next: met.id }, { id: 'timed-out', next: notMet.id }] };
    const spec = { rights: Object.fromEntries(['contacts', 'notes', 'workflows', 'tasks', 'conversations'].map((m) => [m, ROLE_ACTIONS])), hiddenFields: [plan] };
    const published = await asRole(h, 'Kim', spec, async () => {
      const made = ok<{ id: string }>(await rest(h, 'Kim').call('workflows.create', { name: `Plan check ${key('w')}`, type: 'marketing', from: def([w, met, notMet]) }), 'Kim making the workflow');
      return { id: made.id, out: await rest(h, 'Kim').call('workflows.publish', { id: made.id }) };
    });
    if (!published.out.ok) {
      expect(JSON.stringify(published.out.error).toLowerCase(), 'the refusal names the field or the right').toMatch(/field|hidden|permission|right|see/);
      return;
    }
    const dee = await person('Dee', 'Okoro');
    const e = await enrol(published.id, dee);
    ok(await owner().call('contacts.update', { id: dee, fields: { [plan]: 'Gold' } }), "the Owner setting Dee's plan to Gold");
    await h.engine?.settle();
    await h.engine?.settle();
    const after = await enrollment(e.id);
    expect(await tagsOf(dee), `the hidden field never meets the conditions (${JSON.stringify(after.log.map((l) => [l.stepId, l.outcome, l.branch, l.reason]))})`).not.toContain('plan-met');
  });
});

describe('until a recurring window opens', () => {
  it('a window on day 31 of every month, reached in November (30 days), opens on 30 November at its time', async () => {
    const at = new Date(h.clock.now());
    expect([at.getUTCFullYear(), at.getUTCMonth() + 1, at.getUTCDate() < 30], 'guard: the clock is in November 2026 before the 30th').toEqual([2026, 11, true]);
    const after = tag('window-open');
    const w: Step = { id: key('wait'), kind: 'wait', until: { recurring: { every: 'month', dayOfMonth: 31, time: '09:00' } }, next: after.id };
    const wf = await live(h, def([w, after], { timeZone: 'Europe/London' }));
    const eli = await person('Eli', 'Strand');
    const e = await enrol(wf.id, eli);
    expect(e.waitingOn?.kind, `guard: Eli waits (${JSON.stringify(e.log.at(-1))})`).toBe('wait');
    expect(new Date(Date.parse(e.waitingOn?.until ?? '')).toISOString(), 'the window opens on the 30th, the last day of November').toBe('2026-11-30T09:00:00.000Z');
  });
});

describe('moving an Enrollment by hand', () => {
  const chain = (names: string[]): Step[] => {
    const steps = names.map((n) => tag(n));
    return steps.map((s, i) => ({ ...s, next: steps[i + 1]?.id ?? null }));
  };

  it('a move runs the named step at once and never the steps between; the wait it left says who moved it', async () => {
    const [skippedStep, target] = chain(['between', 'moved-here']) as [Step, Step];
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' }, next: skippedStep.id };
    const wf = await live(h, def([w, skippedStep, target]));
    const fay = await person('Fay', 'Lund');
    const e = await enrol(wf.id, fay);
    expect(e.waitingOn?.kind, 'guard: Fay waits').toBe('wait');
    ok(await owner().call('workflows.enrollments.move', { id: e.id, stepId: target.id }), 'moving Fay');
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, 'Fay finishes').toBe('finished');
    expect(await tagsOf(fay), 'only the step she was moved to ran').toEqual(['moved-here']);
    await h.clock.advance(2 * HOUR);
    await h.engine?.settle();
    expect(await tagsOf(fay), "the wait's timer runs nothing later").toEqual(['moved-here']);
    expect(done.log.find((l) => l.stepId === w.id)?.reason ?? '', 'the wait she left says she was moved').toMatch(/moved/i);
  });

  it('in a paused workflow the step it was moved to runs only once the workflow is resumed', async () => {
    const [target] = chain(['moved-while-paused']) as [Step];
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' }, next: target.id };
    const wf = await live(h, def([w, target]));
    const gus = await person('Gus', 'Hale');
    const e = await enrol(wf.id, gus);
    ok(await owner().call('workflows.pause', { id: wf.id }), 'pausing');
    ok(await owner().call('workflows.enrollments.move', { id: e.id, stepId: target.id }), 'moving Gus while paused');
    await h.engine?.settle();
    await h.engine?.settle();
    expect(await tagsOf(gus), 'nothing runs while paused').toEqual([]);
    ok(await owner().call('workflows.resume', { id: wf.id }), 'resuming');
    await settle(e.id, (x) => x.status !== 'active');
    expect(await tagsOf(gus), 'the step runs once resumed').toEqual(['moved-while-paused']);
  });

  it("another Sub-account's Enrollment cannot be moved: not found, exactly as for one that does not exist", async () => {
    const [target] = chain(['birch-step']) as [Step];
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' }, next: target.id };
    const wf = await live(h, def([w, target]), rest(h, OWNER, 'Birch'));
    const zyg = await person('Zygmunt', 'Nowak', {}, 'Birch');
    const e = await enrol(wf.id, zyg, 'Birch');
    const theirs = await owner().call('workflows.enrollments.move', { id: e.id, stepId: target.id });
    const missing = await owner().call('workflows.enrollments.move', { id: '01900000-0000-7000-8000-000000000000', stepId: target.id });
    expect(code(theirs), "moving Birch's Enrollment from Acme").toBe('not_found');
    expect(theirs, 'exactly as for a missing one').toEqual(missing);
    expect((await enrollment(e.id, 'Birch')).currentStepId, "Birch's Enrollment did not move").toBe(w.id);
  });

  it('an Enrollment moved off a text the provider has not taken yet sends that text once, never again', async () => {
    const cell = phone();
    const hana = await person('Hana', 'Ito', { phone: cell });
    const sms: Step = { id: key('sms'), kind: 'send', channel: 'sms', channelAccountId: number.id, body: 'Your whitening session is booked.', next: null };
    const [target] = chain(['after-move']) as [Step];
    sms['next'] = target.id;
    const wf = await live(h, def([sms, target]));
    const busy = { code: 'temporarily_unavailable', message: 'The provider is busy; try again.' };
    h.fakes.sms.failNext(busy, 3);
    const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf.id, recordIds: [hana] }), 'enrolling Hana');
    const id = out.enrollments[0]?.id as string;
    const at = await settle(id, (x) => x.currentStepId === sms.id && x.waitingOn !== null);
    const moved = await owner().call('workflows.enrollments.move', { id, stepId: target.id });
    h.fakes.sms.failNext(busy, 0);
    for (let i = 0; i < 6; i++) {
      await h.clock.advance(60_000);
      await h.engine?.settle();
    }
    const texts = h.fakes.sms.sent.filter((m) => m.to === cell);
    expect(texts.length, `the text goes at most once (move: ${moved.ok ? 'ok' : JSON.stringify(moved.error)}; at ${JSON.stringify(at.waitingOn)})`).toBeLessThanOrEqual(1);
    if (moved.ok) expect(await tagsOf(hana), 'the step it was moved to ran').toContain('after-move');
  });

  it('undoing a move leaves the Enrollment as the engine runs it: back at the wait, which then ends and runs the next step, or refused and unchanged', async () => {
    const [next, target] = chain(['after-wait', 'moved-to']) as [Step, Step];
    next['next'] = null;
    const w: Step = { id: key('wait'), kind: 'wait', for: { amount: 1, unit: 'hours' }, next: next.id };
    const wf = await live(h, def([w, next, target]));
    const ivy = await person('Ivy', 'Quist');
    const e = await enrol(wf.id, ivy);
    expect(e.waitingOn?.kind, 'guard: Ivy waits').toBe('wait');
    ok(await owner().call('workflows.enrollments.move', { id: e.id, stepId: target.id }), 'moving Ivy');
    const movedTo = await settle(e.id, (x) => x.status !== 'active');
    expect(await tagsOf(ivy), 'guard: the move ran its step').toEqual(['moved-to']);
    const entry = await entryOf(h, 'workflows.enrollments.move', e.id);
    const undone = await owner().call('activity-log.undo', { entryId: entry });
    await h.engine?.settle();
    const row = await enrollment(e.id);
    if (!undone.ok) {
      expect({ status: row.status, step: row.currentStepId }, 'refused: the Enrollment is as it was after the move').toEqual({ status: movedTo.status, step: movedTo.currentStepId });
      return;
    }
    await h.clock.advance(2 * HOUR);
    const later = await settle(e.id, (x) => x.status !== 'active');
    expect({ status: later.status, tags: (await tagsOf(ivy)).sort() }, `the row says ${row.status} at ${row.currentStepId}; the engine must agree`).toEqual(
      row.status === 'active' ? { status: 'finished', tags: ['after-wait', 'moved-to'] } : { status: row.status, tags: ['moved-to'] },
    );
  });
});

