// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ROLE_ACTIONS } from '@mados/tools';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Driver } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, STAFF_ACTIONS, asRole, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';
import { SLOW, built, fileTag, lessonOf, type Built } from './attack-workflows-started.ts';

const TAG = fileTag();

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-course-checks.${++tests}`;
});

const owner = () => rest(h, OWNER);

const NAMES = ['Reformer Pilates', 'Prenatal Yoga', 'Spine Mobility', 'Pelvic Floor Basics', 'Cat Cow Flow', 'Thread the Needle', 'Breath Ladder', 'Side Lying Rest'] as const;
const named = (text: string): string[] => NAMES.filter((n) => text.includes(n));

let made: Promise<{ pilates: Built; yoga: Built }> | undefined;
const courses = () =>
  (made ??= (async () => ({
    pilates: await built(h, TAG, 'Reformer Pilates', { 'Spine Mobility': ['Cat Cow Flow', 'Thread the Needle'] }, { offer: false }),
    yoga: await built(h, TAG, 'Prenatal Yoga', { 'Pelvic Floor Basics': ['Breath Ladder', 'Side Lying Rest'] }, { offer: false }),
  }))());

interface Tried {
  problems: string[];
  inProblem: string[];
  inValidate: string[];
  published: string;
  refusedAt: string[];
  inPublish: string[];
}

async function tried(d: Driver, kind: string, options: Record<string, unknown>): Promise<Tried> {
  const part = kind === 'lesson.started' ? 'lessonId' : 'moduleId';
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`course check ${TAG}`], next: null };
  const trigger = { id: key('t'), kind, options, filter: null, start: step.id };
  const draft = ok<{ id: string }>(await d.call('workflows.create', { name: `Course check ${TAG}-${key('w')}`, type: 'marketing', from: { format: 1, triggers: [trigger], steps: [step], settings: {} } }), 'drafting');
  const checked = await d.call('workflows.validate', { id: draft.id });
  const problems = ok<{ problems: { path: string; message: string }[] }>(checked, 'checking the draft').problems;
  const at = (paths: string[], prefix: string) => paths.map((path) => (path.startsWith(prefix) ? path.slice(prefix.length) : `elsewhere ${path}`)).sort();
  const found = problems.find((p) => p.path === `definition.triggers.${trigger.id}.options.${part}`);
  const published = await d.call('workflows.publish', { id: draft.id });
  return {
    problems: at(problems.map((p) => p.path), `definition.triggers.${trigger.id}.options.`),
    inProblem: found === undefined ? [] : named(found.message),
    inValidate: named(JSON.stringify(checked)),
    published: published.ok ? 'ok' : published.error.code,
    refusedAt: published.ok ? [] : at((published.error.fields ?? []).map((f) => f.path), `triggers.${trigger.id}.options.`),
    inPublish: published.ok ? [] : named(JSON.stringify(published.error)),
  };
}

async function pairs(d: Driver): Promise<Record<string, Tried>> {
  const { pilates, yoga } = await courses();
  return {
    lessonOfAnother: await tried(d, 'lesson.started', { courseId: pilates.id, lessonId: lessonOf(yoga, 'Breath Ladder') }),
    moduleStartedOfAnother: await tried(d, 'module.started', { courseId: pilates.id, moduleId: yoga.modules['Pelvic Floor Basics'] }),
    moduleCompletedOfAnother: await tried(d, 'module.completed', { courseId: pilates.id, moduleId: yoga.modules['Pelvic Floor Basics'] }),
    lessonOfItsOwn: await tried(d, 'lesson.started', { courseId: pilates.id, lessonId: lessonOf(pilates, 'Thread the Needle') }),
    lessonAlone: await tried(d, 'lesson.started', { lessonId: lessonOf(yoga, 'Breath Ladder') }),
  };
}

const stopped = (options: string[], names: string[]): Tried => ({ problems: options, inProblem: names, inValidate: names, published: 'invalid_input', refusedAt: options, inPublish: names });
const publishes: Tried = { problems: [], inProblem: [], inValidate: [], published: 'ok', refusedAt: [], inPublish: [] };

const naming = {
  lessonOfAnother: stopped(['lessonId'], ['Reformer Pilates', 'Prenatal Yoga', 'Breath Ladder']),
  moduleStartedOfAnother: stopped(['moduleId'], ['Reformer Pilates', 'Prenatal Yoga', 'Pelvic Floor Basics']),
  moduleCompletedOfAnother: stopped(['moduleId'], ['Reformer Pilates', 'Prenatal Yoga', 'Pelvic Floor Basics']),
  lessonOfItsOwn: publishes,
  lessonAlone: publishes,
};

const workflowsRole = (memberships: readonly (typeof ROLE_ACTIONS)[number][]) => ({
  rights: { workflows: ROLE_ACTIONS.filter((a) => a !== 'manage-settings'), contacts: STAFF_ACTIONS, ...(memberships.length ? { memberships } : {}) },
});

describe("a course trigger's courseId with a part of another course", () => {
  it("as the Owner: a lesson of another course is a problem at validate naming the lesson, its course and the course named, and stops the publish at the trigger's lessonId naming them, as a module of another course does at moduleId for module.started and module.completed; a lesson of the course named, and a lesson alone, publish", async () => {
    expect(await pairs(owner())).toEqual(naming);
  }, SLOW);

  it('as a Role with Workflows and no Memberships: each pair is still a problem at its part at validate and stops the publish there, and no course, module or lesson is named anywhere in either answer; a lesson of the course named is refused at courseId alone, and a lesson alone publishes', async () => {
    const seen = await asRole(h, 'Kim', workflowsRole([]), () => pairs(rest(h, 'Kim')));
    expect(seen).toEqual({
      lessonOfAnother: stopped(['courseId', 'lessonId'], []),
      moduleStartedOfAnother: stopped(['courseId', 'moduleId'], []),
      moduleCompletedOfAnother: stopped(['courseId', 'moduleId'], []),
      lessonOfItsOwn: stopped(['courseId'], []),
      lessonAlone: publishes,
    });
  }, SLOW);

  it('as the same Role with Memberships view: each pair names the part, its course and the course named at validate and in the publish refusal, as for the Owner', async () => {
    const seen = await asRole(h, 'Kim', workflowsRole(['view']), () => pairs(rest(h, 'Kim')));
    expect(seen).toEqual(naming);
  }, SLOW);
});
