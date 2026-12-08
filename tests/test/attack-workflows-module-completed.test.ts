// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';
import { SLOW, alias, built, fileTag, lessonOf, listener, outcomeOf, overlapped, pause, runs, type Built, type Kit, type Member } from './attack-workflows-started.ts';

const TAG = fileTag();

let h: Harness;
let Ms: Kit;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  Ms = await attackCheck<Kit>('workflows-started.ts', 'the portal kit', { h, expect: acceptanceExpect });
  await Ms.openPortal();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-module-completed.${++tests}`;
});

const owner = () => rest(h, OWNER);
const course = (courseAlias: string, outline: Parameters<typeof built>[3]) => built(h, TAG, courseAlias, outline);
const complete = (m: Member, c: Built, lesson: string) => m.d.call('memberships.progress.update', { lessonId: lessonOf(c, lesson), completed: true });
const undoComplete = (m: Member, c: Built, lesson: string) => m.d.call('memberships.progress.update', { lessonId: lessonOf(c, lesson), completed: false });

async function calm(): Promise<void> {
  await Ms.settle();
  await pause(1_500);
  await Ms.settle();
}

async function runsAfter(workflowId: string, contactId: string, n: number, ms = 30_000): Promise<string[]> {
  const until = Date.now() + ms;
  while ((await runs(h, workflowId, contactId, 'module')).length < n && Date.now() < until) {
    await h.engine?.settle();
    await pause(250);
  }
  await calm();
  return runs(h, workflowId, contactId, 'module');
}

const COMPLETIONS = ['memberships.lesson.completed', 'memberships.module.completed', 'memberships.course.completed'];

async function completions(contactId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ event_type: string; data: Record<string, unknown> }>(
    "SELECT event_type, data FROM outbox_events WHERE kind = 'business' AND event_type = ANY ($1::text[]) AND data->>'contactId' = $2 ORDER BY seq",
    [COMPLETIONS, contactId],
  );
  return rows.map((r) => {
    if (r.event_type === 'memberships.lesson.completed') return `completed ${alias(r.data['lessonId'])}`;
    if (r.event_type === 'memberships.module.completed') return `module ${alias(r.data['moduleId'])}${alias(r.data['moduleId']).startsWith(`${alias(r.data['courseId'])}.`) ? '' : ` [courseId ${alias(r.data['courseId'])}]`}`;
    return `course ${alias(r.data['courseId'])}`;
  });
}

async function completedBy(contactId: string, act: () => Promise<unknown>): Promise<string[]> {
  const before = (await completions(contactId)).length;
  await act();
  return (await completions(contactId)).slice(before);
}

describe('module.completed', () => {
  it("starts on the Member's Contact once for each module whose last lesson she completes, handed the course's and the module's ids, after the lesson's event and before the course's; its course and module options take only theirs; a completion given again raises nothing", async () => {
    const one = await course('mc1', { A: ['L1', 'L2'], B: ['L3'] });
    const two = await course('mc2', { A: ['K1'] });
    const any = await listener(h, TAG, 'Any module completed', 'module.completed');
    const ofOne = await listener(h, TAG, "A module of 'mc1' completed", 'module.completed', { courseId: one.id });
    const onlyB = await listener(h, TAG, "'mc1' B completed", 'module.completed', { courseId: one.id, moduleId: one.modules['B'] });
    const ada = await Ms.member('Ada Lovelace', [one.offerId, two.offerId]);
    const raised: Record<string, string[]> = {};
    const outcomes: string[] = [];
    for (const [c, lesson] of [[one, 'L1'], [one, 'L2'], [one, 'L2'], [two, 'K1'], [one, 'L3']] as const) {
      raised[`${alias(c.id)}.${lesson}${raised[`${alias(c.id)}.${lesson}`] ? ' again' : ''}`] = await completedBy(ada.contactId, async () => outcomes.push(outcomeOf(await complete(ada, c, lesson))));
    }
    await calm();
    expect({
      outcomes,
      raised,
      any: await runsAfter(any, ada.contactId, 3),
      ofOne: await runsAfter(ofOne, ada.contactId, 2),
      onlyB: await runsAfter(onlyB, ada.contactId, 1),
    }).toEqual({
      outcomes: ['ok', 'ok', 'ok', 'ok', 'ok'],
      raised: {
        'mc1.L1': ['completed mc1.A.L1'],
        'mc1.L2': ['completed mc1.A.L2', 'module mc1.A'],
        'mc1.L2 again': [],
        'mc2.K1': ['completed mc2.A.K1', 'module mc2.A', 'course mc2'],
        'mc1.L3': ['completed mc1.B.L3', 'module mc1.B', 'course mc1'],
      },
      any: ['module mc1.A', 'module mc2.A', 'module mc1.B'],
      ofOne: ['module mc1.A', 'module mc1.B'],
      onlyB: ['module mc1.B'],
    });
  }, SLOW);

  it('a lesson marked not complete and completed again completes its module again, as its own completion is raised again; marking it not complete raises nothing', async () => {
    const c = await course('mc3', { A: ['L1', 'L2'] });
    const any = await listener(h, TAG, 'Any module completed again', 'module.completed');
    const bob = await Ms.member('Bob', [c.offerId]);
    ok(await complete(bob, c, 'L1'), 'Bob completing L1');
    const first = await completedBy(bob.contactId, async () => ok(await complete(bob, c, 'L2'), 'Bob completing L2'));
    const undone = await completedBy(bob.contactId, async () => ok(await undoComplete(bob, c, 'L2'), 'Bob marking L2 not complete'));
    const again = await completedBy(bob.contactId, async () => ok(await complete(bob, c, 'L2'), 'Bob completing L2 again'));
    expect({ first, undone, again, runs: await runsAfter(any, bob.contactId, 2) }).toEqual({
      first: ['completed mc3.A.L2', 'module mc3.A', 'course mc3'],
      undone: [],
      again: ['completed mc3.A.L2', 'module mc3.A'],
      runs: ['module mc3.A', 'module mc3.A'],
    });
  }, SLOW);

  it("a moduleId that is no module of a course here (Birch's, a lesson's, or one never made) stops the publish, naming the trigger; Acme's own module publishes", async () => {
    const mine = await course('mc4', { A: ['L1'], B: ['L2'] });
    const birch = await built(h, TAG, 'mcB', { A: ['M1'] }, { d: rest(h, 'Birch Admin', 'Birch'), offer: false });
    const publish = async (options: Record<string, unknown>): Promise<string> => {
      const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`module done ${TAG}`], next: null };
      const trigger = { id: key('t'), kind: 'module.completed', options, filter: null, start: step.id };
      const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Module check ${key('w')}`, type: 'marketing', from: { format: 1, triggers: [trigger], steps: [step], settings: {} } }), 'drafting');
      const out: Outcome = await owner().call('workflows.publish', { id: made.id });
      return out.ok ? 'ok' : `${out.error.code}${JSON.stringify(out.error).includes(trigger.id) ? ' naming the trigger' : ''}`;
    };
    expect({
      own: await publish({ courseId: mine.id, moduleId: mine.modules['B'] }),
      moduleAlone: await publish({ moduleId: mine.modules['A'] }),
      birch: await publish({ moduleId: birch.modules['A'] }),
      never: await publish({ moduleId: '01a20000-0000-7000-8000-000000000000' }),
      lessonNotModule: await publish({ moduleId: lessonOf(mine, 'L1') }),
    }).toEqual({
      own: 'ok',
      moduleAlone: 'ok',
      birch: 'invalid_input naming the trigger',
      never: 'invalid_input naming the trigger',
      lessonNotModule: 'invalid_input naming the trigger',
    });
  }, SLOW);

  it("regression: a courseId and a moduleId of another course together stop the publish, naming the trigger, since no completion can match both", async () => {
    const mine = await course('mc6', { A: ['L1'] });
    const other = await course('mc7', { A: ['K1'] });
    const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`module done ${TAG}`], next: null };
    const trigger = { id: key('t'), kind: 'module.completed', options: { courseId: mine.id, moduleId: other.modules['A'] }, filter: null, start: step.id };
    const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Module pair ${key('w')}`, type: 'marketing', from: { format: 1, triggers: [trigger], steps: [step], settings: {} } }), 'drafting');
    const out = await owner().call('workflows.publish', { id: made.id });
    expect(out.ok ? 'ok' : `${out.error.code}${JSON.stringify(out.error).includes(trigger.id) ? ' naming the trigger' : ''}`).toBe('invalid_input naming the trigger');
  }, SLOW);

  it("module.started takes the same check: a courseId and a moduleId of another course are a problem at validate naming the module and both courses, and stop the publish naming the trigger; a module of the course named, and a module alone, publish", async () => {
    const mine = await course('ms1', { Basics: ['L1'], Breath: ['L2'] });
    const other = await course('ms2', { Core: ['K1'] });
    const tried = async (options: Record<string, unknown>): Promise<{ problem: string; published: string }> => {
      const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`module begun ${TAG}`], next: null };
      const trigger = { id: key('t'), kind: 'module.started', options, filter: null, start: step.id };
      const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Module start pair ${key('w')}`, type: 'marketing', from: { format: 1, triggers: [trigger], steps: [step], settings: {} } }), 'drafting');
      const checked = ok<{ problems: { path: string; message: string }[] }>(await owner().call('workflows.validate', { id: made.id }), 'checking the draft');
      const found = checked.problems.find((x) => x.path.includes(trigger.id));
      const named = found === undefined ? [] : [['the module', 'Core'], ['its course', other.name], ['the course named', mine.name]].filter(([, n]) => found.message.includes(n ?? '')).map(([w]) => w);
      const out: Outcome = await owner().call('workflows.publish', { id: made.id });
      return {
        problem: found === undefined ? 'none' : `naming ${named.join(', ') || 'none of them'}`,
        published: out.ok ? 'ok' : `${out.error.code}${JSON.stringify(out.error).includes(trigger.id) ? ' naming the trigger' : ''}`,
      };
    };
    expect({
      otherCourse: await tried({ courseId: mine.id, moduleId: other.modules['Core'] }),
      ownCourse: await tried({ courseId: mine.id, moduleId: mine.modules['Breath'] }),
      moduleAlone: await tried({ moduleId: other.modules['Core'] }),
    }).toEqual({
      otherCourse: { problem: 'naming the module, its course, the course named', published: 'invalid_input naming the trigger' },
      ownCourse: { problem: 'none', published: 'ok' },
      moduleAlone: { problem: 'none', published: 'ok' },
    });
  }, SLOW);
});

describe('the last lessons of a course completed at once', () => {
  it("the last two lessons, of one module or of two, completed at once on a course with a certificate and a badge rule: each completion is ok, each module and the course are completed once, one certificate is issued and one badge awarded, and no deadlock", async () => {
    const template = ok<{ id: string }>(
      await owner().call('memberships.certificates.templates.update', { name: `Pilates graduate ${TAG}-${key('t')}`, title: 'Pilates graduate', body: 'This certifies that {{ contact.first_name }} completed the course.' }),
      'the certificate template',
    );
    const shapes: { name: string; outline: Record<string, string[]>; last: [string, string] }[] = [
      { name: 'one module', outline: { A: ['L1'], B: ['L2', 'L3'] }, last: ['L2', 'L3'] },
      { name: 'two modules', outline: { A: ['L1', 'L2'], B: ['L3'] }, last: ['L2', 'L3'] },
      { name: 'one module again', outline: { A: ['L1', 'L2', 'L3'] }, last: ['L2', 'L3'] },
    ];
    const before = await deadlocksAtStart(h);
    const seen: Record<string, unknown> = {};
    const want: Record<string, unknown> = {};
    for (const [i, shape] of shapes.entries()) {
      const c = await course(`race${i + 1}`, shape.outline);
      ok(await owner().call('memberships.courses.update', { id: c.id, certificateTemplateId: template.id }), 'the course issuing the certificate');
      ok(await owner().call('memberships.courses.publish', { id: c.id }), 'publishing the course again');
      const badge = ok<{ id: string }>(await owner().call('memberships.badges.create', { name: `Finished ${c.name}`, rule: { on: 'course-completed', courseId: c.id } }), 'the badge');
      const m = await Ms.member(['Ada Lovelace', 'Bob', 'Cy'][i] ?? 'Cy', [c.offerId]);
      ok(await complete(m, c, 'L1'), 'the first lesson');
      let outcomes: string[] = [];
      let waited = 0;
      const raised = await completedBy(m.contactId, async () => {
        const out = await overlapped(h, m.contactId, [() => complete(m, c, shape.last[0]), () => complete(m, c, shape.last[1])]);
        outcomes = out.outcomes.map(outcomeOf);
        waited = out.waited;
      });
      await calm();
      const { rows: certs } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM membership_certificates WHERE contact_id = $1', [m.contactId]);
      const { rows: awards } = await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM membership_badge_awards WHERE contact_id = $1 AND badge_id = $2', [m.contactId, badge.id]);
      const r = `race${i + 1}`;
      const finished = Object.entries(shape.outline)
        .filter(([, lessons]) => lessons.includes(shape.last[0]) || lessons.includes(shape.last[1]))
        .map(([m]) => `module ${r}.${m}`);
      seen[shape.name] = {
        outcomes,
        bothWaited: waited >= 2,
        raised: [...raised].sort(),
        certificates: certs[0]?.n ?? 0,
        badges: awards[0]?.n ?? 0,
      };
      want[shape.name] = {
        outcomes: ['ok', 'ok'],
        bothWaited: true,
        raised: [`completed ${alias(c.lessons[shape.last[0]])}`, `completed ${alias(c.lessons[shape.last[1]])}`, `course ${r}`, ...finished].sort(),
        certificates: 1,
        badges: 1,
      };
    }
    const after = await settledDeadlocks(h);
    expect({ seen, deadlocks: after - before }).toEqual({ seen: want, deadlocks: 0 });
  }, 2 * SLOW);
});
