// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, entryOf, ok, rest } from './attack-records.ts';
import { key, live, publish, setDraft, tag, type Step } from './attack-workflows.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { fund } from './attack-email.ts';

let h: Harness;
let numberId = '';
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await fund(h, 'Acme');
  numberId = (await connectNumber(h, 'Acme')).id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const HOUR = 3_600_000;
const ADMIN = 'Acme Admin';

interface Enrollment {
  id: string;
  status: string;
  version: number;
  endReason: string | null;
  currentStepId: string | null;
  waitingOn: { kind: string; until: string | null; reason?: string | null } | null;
  log: { stepId: string | null; outcome: string; branch?: string | null; reason: string | null; input?: unknown; output?: unknown }[];
}

const owner = () => rest(h, OWNER);

async function person(firstName: string, lastName: string, extra: Record<string, unknown> = {}): Promise<{ id: string; email: string }> {
  const email = `${firstName}.${lastName}.${key('p')}@example.com`.toLowerCase();
  const id = ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email, ...extra }), `adding ${firstName} ${lastName}`).id;
  return { id, email };
}

async function tagsOf(id: string): Promise<string[]> {
  const c = ok<{ tags: { name: string }[] }>(await owner().call('contacts.get', { id }), 'reading the Contact');
  return c.tags.map((t) => t.name.toLowerCase());
}

async function addTags(id: string, tags: string[]): Promise<void> {
  ok(await owner().call('records.tags.add', { recordId: id, tags }), `tagging ${tags.join(', ')}`);
}

async function enrollment(id: string): Promise<Enrollment> {
  return ok<Enrollment>(await rest(h, ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function enrollmentsOf(workflowId: string, recordId: string): Promise<Enrollment[]> {
  const list = ok<{ enrollments: (Enrollment & { test?: boolean })[] }>(await rest(h, ADMIN).call('workflows.enrollments.list', { workflowId, recordId, limit: 50 }), 'listing Enrollments');
  return list.enrollments.filter((e) => e.test !== true);
}

async function settle(id: string, until: (e: Enrollment) => boolean = (e) => e.status !== 'active' || e.waitingOn !== null): Promise<Enrollment> {
  for (let i = 0; i < 40; i++) {
    await h.engine?.settle();
    const e = await enrollment(id);
    if (until(e)) return e;
  }
  return enrollment(id);
}

async function enrol(workflowId: string, recordId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling');
  const id = out.enrollments[0]?.id;
  expect(id, 'guard: an Enrollment was made').toBeTruthy();
  return settle(id as string);
}

async function advance(ms: number): Promise<void> {
  await h.clock.advance(ms);
  await h.engine?.settle();
}

const wait = (amount: number, unit: 'seconds' | 'minutes' | 'hours' | 'days', next: string | null, id = key('wait')): Step => ({ id, kind: 'wait', for: { amount, unit }, next });
const tagStep = (name: string, next: string | null = null, id = key('tag')): Step => tag(name, id, next);
const goal = (tagName: string, next: string | null, id = key('goal')): Step => ({ id, kind: 'goal', condition: { tag: tagName }, whenUnmet: 'end', next });
const def = (steps: Step[], settings: Record<string, unknown> = {}, triggers: Record<string, unknown>[] = []) => ({ format: 1, triggers, steps, settings });

async function knownTag(name: string): Promise<string> {
  await owner().call('tags.create', { name });
  return name;
}

describe('pause', () => {
  it('a goal met while the workflow is paused moves nothing until it is resumed, then the Contact jumps to the goal and the skipped step never runs', async () => {
    const won = await knownTag(`customer-${key('g')}`.toLowerCase());
    const after = tagStep('after-goal');
    const g = goal(won, after.id);
    const skippedStep = tagStep('day-3-email', g.id);
    const w = wait(1, 'hours', skippedStep.id);
    const wf = await live(h, def([w, skippedStep, g, after]));
    const ada = await person('Ada', 'Quinn');
    const e = await enrol(wf.id, ada.id);
    expect(e.waitingOn?.kind, 'guard: Ada waits at the wait').toBe('wait');
    ok(await owner().call('workflows.pause', { id: wf.id }), 'pausing it');
    await addTags(ada.id, [won]);
    await h.engine?.settle();
    const held = await enrollment(e.id);
    expect(held.status, 'Ada is still in the workflow while it is paused').toBe('active');
    expect(await tagsOf(ada.id), 'nothing after the goal runs while paused').not.toContain('after-goal');
    ok(await owner().call('workflows.resume', { id: wf.id }), 'resuming it');
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, `Ada finishes once resumed (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome]))})`).toBe('finished');
    expect(await tagsOf(ada.id), 'she jumped to the goal and went on after it').toContain('after-goal');
    await advance(2 * HOUR);
    expect(await tagsOf(ada.id), 'the step the goal skipped never runs, even once its wait would have ended').not.toContain('day-3-email');
  });

  it('a reply wait that times out while the workflow is paused takes its no-reply branch once, only after the resume', async () => {
    const replied = tagStep('replied');
    const silent = tagStep('no-reply');
    const w: Step = { id: key('wait'), kind: 'wait', event: { kind: 'reply', within: { amount: 1, unit: 'hours' } }, branches: [{ id: 'replied', next: replied.id }, { id: 'no-reply', next: silent.id }] };
    const wf = await live(h, def([w, replied, silent]));
    const bob = await person('Bob', 'Tran');
    const e = await enrol(wf.id, bob.id);
    expect([e.status, e.currentStepId], 'guard: Bob waits for a reply').toEqual(['active', w.id]);
    ok(await owner().call('workflows.pause', { id: wf.id }), 'pausing it');
    await advance(2 * HOUR);
    const held = await enrollment(e.id);
    expect(held.status, 'Bob is held while paused').toBe('active');
    expect(await tagsOf(bob.id), 'no branch is taken while paused').toEqual([]);
    ok(await owner().call('workflows.resume', { id: wf.id }), 'resuming it');
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, 'Bob finishes once resumed').toBe('finished');
    expect(await tagsOf(bob.id), 'he took the no-reply branch, once').toEqual(['no-reply']);
    expect(done.log.filter((l) => l.stepId === w.id && l.outcome === 'branched').map((l) => l.branch), `the wait ended once, by its no-reply branch (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome, l.branch]))})`).toEqual(['no-reply']);
  });

  it('a trigger firing while the workflow is paused starts nothing; after the resume the next firing starts the Contact', async () => {
    const word = `vip-${key('v')}`.toLowerCase();
    const step = tagStep('welcomed');
    const t = { id: key('t'), kind: 'tag.added', options: { tag: word }, filter: null, start: step.id };
    const wf = await live(h, def([step], {}, [t]));
    ok(await owner().call('workflows.pause', { id: wf.id }), 'pausing it');
    const cara = await person('Cara', 'Lind');
    await addTags(cara.id, [word]);
    await h.engine?.settle();
    await h.engine?.settle();
    expect(await enrollmentsOf(wf.id, cara.id), 'the paused workflow started nothing').toEqual([]);
    ok(await owner().call('workflows.resume', { id: wf.id }), 'resuming it');
    const dan = await person('Dan', 'Moss');
    await addTags(dan.id, [word]);
    let started: Enrollment[] = [];
    for (let i = 0; i < 20 && started.length === 0; i++) {
      await h.engine?.settle();
      started = await enrollmentsOf(wf.id, dan.id);
    }
    expect(started.length, 'guard: once resumed the trigger starts the next Contact').toBe(1);
  });

  it("a step adding the Contact to a paused workflow is skipped saying it is paused, and the Contact is not enrolled there", async () => {
    const target = await live(h, def([tagStep('welcomed')]));
    ok(await owner().call('workflows.pause', { id: target.id }), "pausing 'Welcome series'");
    const add: Step = { id: key('add'), kind: 'workflow', action: 'add', workflowIds: [target.id], next: null };
    const nurture = await live(h, def([add]));
    const eve = await person('Eve', 'Park');
    const e = await settle((await enrol(nurture.id, eve.id)).id, (x) => x.status !== 'active');
    const entry = e.log.filter((l) => l.stepId === add.id).at(-1);
    expect(entry?.outcome, `the add step is skipped (${JSON.stringify(entry)})`).toBe('skipped');
    expect((entry?.reason ?? '').toLowerCase(), 'its reason says the workflow is paused').toContain('paused');
    expect(await enrollmentsOf(target.id, eve.id), 'Eve is not enrolled in the paused workflow').toEqual([]);
  });
});

describe('delete', () => {
  it("the timer of an Enrollment the delete ended never runs a step: not after its wait, nor after a restore and a new publish", async () => {
    const after = tagStep('after-delete');
    const w = wait(1, 'hours', after.id);
    const wf = await live(h, def([w, after]));
    const fay = await person('Fay', 'Holt');
    const e = await enrol(wf.id, fay.id);
    expect(e.waitingOn?.kind, 'guard: Fay waits at the wait').toBe('wait');
    ok(await owner().call('workflows.delete', { id: wf.id, confirm: true }), 'deleting it');
    await advance(2 * HOUR);
    const ended = await enrollment(e.id);
    expect(ended.status, 'Fay is ended').toBe('ended');
    expect(await tagsOf(fay.id), 'the step after the wait never ran').not.toContain('after-delete');
    ok(await owner().call('workflows.restore', { id: wf.id }), 'restoring it');
    await publish(owner(), wf.id);
    await advance(2 * HOUR);
    expect((await enrollment(e.id)).status, 'Fay stays ended after the restore and publish').toBe('ended');
    expect(await tagsOf(fay.id), 'and the step still never ran').not.toContain('after-delete');
    expect((await enrollmentsOf(wf.id, fay.id)).length, 'the restore started no new Enrollment').toBe(1);
  });

  it('undoing the delete brings no ended Enrollment back to life: its wait passes and no step runs', async () => {
    const after = tagStep('after-undo');
    const w = wait(1, 'hours', after.id);
    const wf = await live(h, def([w, after]));
    const gus = await person('Gus', 'Ferro');
    const e = await enrol(wf.id, gus.id);
    expect(e.waitingOn?.kind, 'guard: Gus waits at the wait').toBe('wait');
    ok(await owner().call('workflows.delete', { id: wf.id, confirm: true }), 'deleting it');
    const entry = await entryOf(h, 'workflows.delete', wf.id);
    await owner().call('activity-log.undo', { entryId: entry });
    await advance(2 * HOUR);
    expect((await enrollment(e.id)).status, 'Gus stays ended').toBe('ended');
    expect(await tagsOf(gus.id), 'the step after the wait never ran').not.toContain('after-undo');
  });
});

describe('editing a live workflow while a Contact is inside it', () => {
  it('a Contact waiting at a step keeps her version: its wait length and its later step, though the new version lengthens the wait and removes that step', async () => {
    const v1After = tagStep('v1-after');
    const w = wait(1, 'hours', v1After.id);
    const wf = await live(h, def([w, v1After]));
    const hana = await person('Hana', 'Sato');
    const e = await enrol(wf.id, hana.id);
    expect(e.waitingOn?.kind, 'guard: Hana waits at the wait').toBe('wait');
    const v2After = tagStep('v2-after');
    await setDraft(owner(), wf.id, def([{ ...w, for: { amount: 5, unit: 'hours' }, next: v2After.id }, v2After]));
    await publish(owner(), wf.id);
    await advance(HOUR + 60_000);
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.version, 'Hana is on version 1').toBe(1);
    expect(done.status, `Hana finishes after her version's one-hour wait (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome]))})`).toBe('finished');
    expect(await tagsOf(hana.id), "she ran version 1's step, which version 2 removed, and not version 2's").toEqual(['v1-after']);
    const ivan = await person('Ivan', 'Petrov');
    const next = await enrol(wf.id, ivan.id);
    expect(next.version, 'the next Contact starts on version 2').toBe(2);
  });

  it("a Contact waiting before a split keeps her version's branch, though the new version sends that branch somewhere else", async () => {
    const v1Path = tagStep('v1-path');
    const split: Step = { id: key('split'), kind: 'split', branches: [{ id: 'all', percent: 100, next: v1Path.id }, { id: 'none', percent: 0, next: null }] };
    const w = wait(1, 'hours', split.id);
    const wf = await live(h, def([w, split, v1Path]));
    const jo = await person('Jo', 'Reyes');
    const e = await enrol(wf.id, jo.id);
    expect(e.waitingOn?.kind, 'guard: Jo waits at the wait').toBe('wait');
    const v2Path = tagStep('v2-path');
    await setDraft(owner(), wf.id, def([w, { ...split, branches: [{ id: 'all', percent: 100, next: v2Path.id }, { id: 'none', percent: 0, next: null }] }, v2Path]));
    await publish(owner(), wf.id);
    await advance(HOUR + 60_000);
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, `Jo finishes (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome, l.reason]))})`).toBe('finished');
    expect(await tagsOf(jo.id), "she took version 1's branch to version 1's step").toEqual(['v1-path']);
  });
});

describe('goals', () => {
  it('a goal met while the Contact waits for a reply jumps her to the goal: neither branch of the wait runs', async () => {
    const won = await knownTag(`booked-${key('g')}`.toLowerCase());
    const after = tagStep('after-goal');
    const g = goal(won, after.id);
    const replied = tagStep('replied', g.id);
    const silent = tagStep('no-reply', g.id);
    const w: Step = { id: key('wait'), kind: 'wait', event: { kind: 'reply', within: { amount: 2, unit: 'days' } }, branches: [{ id: 'replied', next: replied.id }, { id: 'no-reply', next: silent.id }] };
    const wf = await live(h, def([w, replied, silent, g, after]));
    const kai = await person('Kai', 'Nakamura');
    const e = await enrol(wf.id, kai.id);
    expect([e.status, e.currentStepId], 'guard: Kai waits for a reply').toEqual(['active', w.id]);
    await addTags(kai.id, [won]);
    const done = await settle(e.id, (x) => x.status !== 'active');
    expect(done.status, `Kai reaches the goal and finishes (${JSON.stringify(done.log.map((l) => [l.stepId, l.outcome]))})`).toBe('finished');
    expect((await tagsOf(kai.id)).filter((t) => t !== won).sort(), 'only the step after the goal ran').toEqual(['after-goal']);
    await advance(3 * 24 * HOUR);
    expect((await tagsOf(kai.id)).filter((t) => t !== won).sort(), "the wait's time-out never runs its branch later").toEqual(['after-goal']);
  });
});

describe('a Contact erased while she waits', () => {
  it('no step after the erasure puts her name, email or phone back into the Enrollment log', async () => {
    const number = phone();
    const lia = await person('Liadan', 'Okonkwo', { phone: number });
    const sms: Step = { id: key('sms'), kind: 'send', channel: 'sms', channelAccountId: numberId, body: 'Hi {{contact.first_name}}, your email is {{contact.email}}', next: null };
    const note: Step = { id: key('note'), kind: 'note', body: 'Spoke with {{contact.first_name}} at {{contact.phone}}', next: sms.id };
    const w = wait(1, 'hours', note.id);
    const wf = await live(h, def([w, note, sms]));
    const e = await enrol(wf.id, lia.id);
    expect(e.waitingOn?.kind, 'guard: Liadan waits at the wait').toBe('wait');
    ok(await rest(h, ADMIN).call('contacts.erase', { id: lia.id }), 'erasing Liadan');
    await h.engine?.settle();
    await advance(2 * HOUR);
    const after = await settle(e.id, (x) => x.status !== 'active');
    const shown = JSON.stringify(after.log).toLowerCase();
    const digits = number.slice(2);
    for (const word of ['liadan', lia.email, digits, `${digits.slice(3, 6)}-${digits.slice(6)}`, `${digits.slice(3, 6)} ${digits.slice(6)}`]) {
      expect(shown, `the log holds no "${word}" (${JSON.stringify(after.log.map((l) => [l.stepId, l.outcome, l.reason]))})`).not.toContain(word);
    }
    const texts = h.fakes.sms.sent.filter((m) => m.to === number);
    expect(texts.map((m) => m.body), 'no text goes to her number after she was erased').toEqual([]);
  });
});

describe('two workflows on one Contact at once', () => {
  it('two workflows tagging and noting one Contact at the same moment both land: no tag is lost', async () => {
    const one = await live(h, def([tagStep('from-one'), tagStep('also-one')].map((s, i, all) => ({ ...s, next: all[i + 1]?.id ?? null }))));
    const two = await live(h, def([tagStep('from-two'), tagStep('also-two')].map((s, i, all) => ({ ...s, next: all[i + 1]?.id ?? null }))));
    const mo = await person('Mo', 'Abbasi');
    const outs = await Promise.all([owner().call('workflows.enrol', { workflowId: one.id, recordIds: [mo.id] }), rest(h, ADMIN).call('workflows.enrol', { workflowId: two.id, recordIds: [mo.id] })]);
    const ids = outs.map((o) => ok<{ enrollments: { id: string }[] }>(o, 'enrolling').enrollments[0]?.id ?? '');
    for (const id of ids) expect((await settle(id, (x) => x.status !== 'active')).status, 'each Enrollment finishes').toBe('finished');
    expect((await tagsOf(mo.id)).sort(), 'all four tags landed').toEqual(['also-one', 'also-two', 'from-one', 'from-two']);
  });
});
