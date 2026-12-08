// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boot, defaultTools, type Driver, type Harness, type Outcome } from '../src/index.ts';

const OWNER = 'Owner of Harbor';
const KESTREL = 'Owner of Kestrel';

let h: Harness;
const sub = (name: string): string => h.world.subAccount(name).id;
const rest = (who: string, subAccount: string | null = null): Driver => h.as(who, { subAccount }).driver('rest');
const owner = (subAccount: string | null = null): Driver => rest(OWNER, subAccount);
const lee = (): Driver => rest('Lee', 'Birch');
const codeOf = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);
const why = (o: Outcome): string => (o.ok ? `ok ${JSON.stringify(o.data).slice(0, 300)}` : `${o.error.code}: ${o.error.message}`);
const stamp = newId().slice(-6);

function ok<T = Record<string, unknown>>(o: Outcome, what: string): T {
  if (!o.ok) throw new Error(`${what}: ${JSON.stringify(o.error)}`);
  return o.data as T;
}

type Obj = Record<string, unknown>;
type Rights = Record<string, readonly string[]>;

let roles = 0;

async function asLee<T>(rights: Rights, fn: () => Promise<T>): Promise<T> {
  const role = ok<{ id: string }>(
    await owner().call('roles.create', { name: `Copy into ${stamp} ${++roles}`, rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) }),
    'a Role for Lee',
  );
  ok(await owner().call('users.role.set', { userId: h.world.user('Lee').id, role: { roleId: role.id } }), 'Lee on it');
  try {
    return await fn();
  } finally {
    ok(await owner().call('users.role.set', { userId: h.world.user('Lee').id, role: { builtIn: 'user' } }), 'Lee back on User');
  }
}

const CREATE_ONLY: Rights = { memberships: ['view', 'create'], marketing: ['view', 'create'], ai: ['view', 'create'] };
const COURSE_EDITOR: Rights = { memberships: ['view', 'create', 'edit'] };

interface Lesson {
  id: string;
  name: string;
}
interface Course {
  id: string;
  name: string;
  status: string;
  lessonCount: number;
  version: number;
  modules: { id: string; name: string; lessons: Lesson[] }[];
}

const REPLACEMENT = { name: 'Replaced outline', modules: [{ name: 'Only module', lessons: [{ name: 'Only lesson', kind: 'text', body: 'Replaced.' }] }] };
const EMPTY = { name: 'Emptied', modules: [] };

async function makeCourse(place: string, name: string): Promise<Course> {
  return ok<Course>(
    await owner(place).call('memberships.courses.create', {
      name: `${name} ${stamp}`,
      modules: [
        {
          name: 'Start here',
          lessons: [
            { name: 'Welcome', kind: 'text', body: 'Hello and welcome.' },
            { name: 'Breathing', kind: 'text', body: 'In for four, out for six.' },
          ],
        },
        { name: 'Going further', lessons: [{ name: 'Balance', kind: 'text', body: 'Stand tall on one foot.' }] },
      ],
    }),
    `the course ${name} in ${place}`,
  );
}

async function courseNow(place: string, id: string): Promise<Course> {
  return ok<Course>(await owner(place).call('memberships.courses.get', { id }), `reading the course ${id}`);
}

const lessonIds = (c: Course): string[] => c.modules.flatMap((m) => m.lessons.map((l) => l.id));
const partIds = (c: Course): string[] => [...c.modules.map((m) => m.id), ...lessonIds(c)];

async function trashed(ids: string[]): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM membership_objects WHERE id = ANY ($1::uuid[]) AND deleted_at IS NOT NULL', [ids]);
  return Number(rows[0]?.n ?? 0);
}

async function newestEntry(action: string, place: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM activity_log WHERE sub_account_id = $1 AND action = $2 ORDER BY at DESC, id DESC LIMIT 1', [sub(place), action]);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`no ${action} entry in ${place}`);
  return id;
}

beforeAll(async () => {
  h = await boot({ tools: defaultTools });
  ok(await owner().call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

describe('memberships.courses.copy with into', () => {
  it('a Role with create but not edit in Memberships is refused into for a definition, an empty one, a course by id and an id that names nothing, and the course, its modules and lessons are as they were', async () => {
    const course = await makeCourse('Birch', 'Yoga basics');
    const other = await makeCourse('Birch', 'Pilates');
    const before = await courseNow('Birch', course.id);
    const out = await asLee(CREATE_ONLY, async () => ({
      update: codeOf(await lee().call('memberships.courses.update', { id: course.id, name: 'Renamed by Lee' })),
      definition: await lee().call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }),
      empty: await lee().call('memberships.courses.copy', { definition: EMPTY, into: course.id }),
      byId: await lee().call('memberships.courses.copy', { id: other.id, into: course.id }),
      nothing: await lee().call('memberships.courses.copy', { definition: REPLACEMENT, into: newId() }),
    }));
    expect(
      { update: out.update, definition: codeOf(out.definition), empty: codeOf(out.empty), byId: codeOf(out.byId), nothing: codeOf(out.nothing) },
      `${why(out.definition)} | ${why(out.nothing)}`,
    ).toEqual({ update: 'forbidden', definition: 'forbidden', empty: 'forbidden', byId: 'forbidden', nothing: 'forbidden' });
    expect(why(out.nothing)).toBe(why(out.definition));
    expect(await courseNow('Birch', course.id), 'the course as it was, version included').toEqual(before);
    expect(await trashed(partIds(before)), 'none of its modules or lessons in the trash').toBe(0);
  });

  it('the same Role still makes a new copy, from a definition and from a course by id, as a draft, and the original is untouched', async () => {
    const course = await makeCourse('Birch', 'Meditation');
    const before = await courseNow('Birch', course.id);
    const out = await asLee(CREATE_ONLY, async () => ({
      fromDefinition: await lee().call('memberships.courses.copy', { definition: REPLACEMENT, name: `Lee's own ${stamp}` }),
      fromId: await lee().call('memberships.courses.copy', { id: course.id }),
    }));
    const a = ok<Course>(out.fromDefinition, 'a copy from a definition');
    const b = ok<Course>(out.fromId, 'a copy of the course by id');
    expect({ a: [a.status, a.lessonCount, a.id === course.id], b: [b.status, b.lessonCount, b.id === course.id] }).toEqual({ a: ['draft', 1, false], b: ['draft', 3, false] });
    expect(await courseNow('Birch', course.id), 'the original as it was').toEqual(before);
  });

  it('a Role with edit in Memberships replaces the course in place: same id, the new outline, the old modules and lessons in the trash', async () => {
    const course = await makeCourse('Birch', 'Stretching');
    const before = await courseNow('Birch', course.id);
    const out = await asLee(COURSE_EDITOR, async () => lee().call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }));
    const made = ok<Course>(out, 'Lee replacing the course');
    const after = await courseNow('Birch', course.id);
    expect({
      id: made.id === course.id,
      status: after.status,
      outline: after.modules.map((m) => [m.name, m.lessons.map((l) => l.name)]),
      trashed: await trashed(partIds(before)),
    }).toEqual({ id: true, status: before.status, outline: [['Only module', ['Only lesson']]], trashed: partIds(before).length });
  });

  it("another Sub-account's or another Account's into is not found, as an id that names nothing, and the course is as it was", async () => {
    const course = await makeCourse('Birch', 'Tai chi');
    const before = await courseNow('Birch', course.id);
    const acme = owner('Acme');
    const kestrel = rest(KESTREL, 'Kestrel');
    const out = {
      acme: why(await acme.call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id })),
      acmeNothing: why(await acme.call('memberships.courses.copy', { definition: REPLACEMENT, into: newId() })),
      kestrel: why(await kestrel.call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id })),
      kestrelNothing: why(await kestrel.call('memberships.courses.copy', { definition: REPLACEMENT, into: newId() })),
    };
    expect(out.acme).toMatch(/^not_found/);
    expect(out.acme).toBe(out.acmeNothing);
    expect(out.kestrel).toMatch(/^not_found/);
    expect(out.kestrel).toBe(out.kestrelNothing);
    expect(await courseNow('Birch', course.id)).toEqual(before);
  });

  it("an assistant acting for Lee follows Lee's Role: refused into while he may only create (a new copy still made), allowed once he may edit", async () => {
    const course = await makeCourse('Birch', 'Breathwork');
    const before = await courseNow('Birch', course.id);
    const tools = ['memberships.courses.copy', 'memberships.courses.get'];
    const refused = await asLee(CREATE_ONLY, async () => {
      const agent = h.assistant('Lee', { subAccount: 'Birch', tools }).driver('mcp');
      return {
        into: await agent.call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }),
        fresh: await agent.call('memberships.courses.copy', { definition: REPLACEMENT, name: `Assistant's own ${stamp}` }),
      };
    });
    expect({ into: codeOf(refused.into), fresh: codeOf(refused.fresh) }, `${why(refused.into)} | ${why(refused.fresh)}`).toEqual({ into: 'forbidden', fresh: 'ok' });
    expect(await courseNow('Birch', course.id), 'the course as it was after the refusal').toEqual(before);
    const allowed = await asLee(COURSE_EDITOR, async () => h.assistant('Lee', { subAccount: 'Birch', tools }).driver('mcp').call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }));
    expect(codeOf(allowed), why(allowed)).toBe('ok');
    expect((await courseNow('Birch', course.id)).modules.map((m) => m.name)).toEqual(['Only module']);
  });

  async function ownersInto(name: string): Promise<{ course: Course; entryId: string; outline: string[] }> {
    const course = await makeCourse('Birch', name);
    ok(await owner('Birch').call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }), "the Owner replacing the course's outline");
    const entryId = await newestEntry('memberships.courses.copy', 'Birch');
    return { course, entryId, outline: (await courseNow('Birch', course.id)).modules.map((m) => m.name) };
  }
  const outlineOf = async (id: string): Promise<string[]> => (await courseNow('Birch', id)).modules.map((m) => m.name);

  it("undoing the Owner's copy with into, which puts the course's old outline back, is refused a Role with create alone and allowed one with edit and delete", async () => {
    const { course, entryId, outline } = await ownersInto('Yin yoga');
    const refused = await asLee({ ...CREATE_ONLY, contacts: ['view', 'edit'] }, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(refused), outline: await outlineOf(course.id) }, why(refused)).toEqual({ code: 'forbidden', outline });
    const undone = await asLee({ memberships: ['view', 'create', 'edit', 'delete'], contacts: ['view', 'edit'] }, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(undone), outline: await outlineOf(course.id) }, why(undone)).toEqual({ code: 'ok', outline: ['Start here', 'Going further'] });
  });

  it("regression: a Role with create and delete but not edit in Memberships is refused undoing the Owner's copy with into, and the course's outline stays", async () => {
    const { course, entryId, outline } = await ownersInto('Hatha yoga');
    const out = await asLee({ memberships: ['view', 'create', 'delete'], contacts: ['view', 'edit'] }, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), outline: await outlineOf(course.id) }, why(out)).toEqual({ code: 'forbidden', outline });
  });
});

const EMPTY_TREE = { campaign: { objective: 'leads', budget: null, budgetAt: 'campaign', shareBudget: false, specialAdCategories: [] }, adSets: [] };

async function adTemplateIn(place: string, name: string): Promise<string> {
  return ok<{ id: string }>(
    await owner(place).call('ad-templates.copy', { name: `${name} ${stamp}`, network: 'fake-ads', objective: 'leads', category: 'Dentist', tags: ['spring'], definition: EMPTY_TREE }),
    `the ad template ${name} in ${place}`,
  ).id;
}

async function knowledgeBaseIn(place: string, name: string): Promise<string> {
  return ok<{ id: string }>(
    await owner(place).call('knowledge-bases.create', {
      name: `${name} ${stamp}`,
      sources: [
        { kind: 'qa', question: 'Do you open on Sundays?', answer: 'No, Monday to Saturday.' },
        { kind: 'qa', question: 'Is there parking?', answer: 'Yes, behind the clinic.' },
      ],
    }),
    `the knowledge base ${name} in ${place}`,
  ).id;
}

const adNow = async (place: string, id: string): Promise<Obj> => ok<Obj>(await owner(place).call('ad-templates.get', { id }), `the ad template ${id}`);
const kbNow = async (place: string, id: string): Promise<{ name: string; sources: Obj[]; tables: unknown[] }> =>
  ok<{ name: string; sources: Obj[]; tables: unknown[] }>(await owner(place).call('knowledge-bases.export', { id }), `the knowledge base ${id}`);

describe('ad-templates.copy and knowledge-bases.copy with into', () => {
  let ad = '';
  let kb = '';
  beforeAll(async () => {
    ad = await adTemplateIn('Birch', 'Check-up ad');
    kb = await knowledgeBaseIn('Birch', 'Clinic FAQ');
  });

  it('create alone, and edit and delete in AI without manage-settings, are refused into, the template and the base are as they were, and a new copy still works', async () => {
    const adBefore = await adNow('Birch', ad);
    const kbBefore = await kbNow('Birch', kb);
    const out = await asLee({ marketing: ['view', 'create'], ai: ['view', 'create', 'edit', 'delete'] }, async () => ({
      adInto: await lee().call('ad-templates.copy', { name: 'Renamed by Lee', network: 'fake-ads', objective: 'leads', definition: EMPTY_TREE, into: ad }),
      kbInto: await lee().call('knowledge-bases.copy', { name: 'Emptied by Lee', definition: { sources: [], tables: [] }, into: kb }),
      adNew: codeOf(await lee().call('ad-templates.copy', { name: `Lee's ad ${stamp}`, network: 'fake-ads', objective: 'leads', definition: EMPTY_TREE })),
      kbNew: codeOf(await lee().call('knowledge-bases.copy', { name: `Lee's base ${stamp}`, definition: { sources: [{ kind: 'qa', question: 'Hours?', answer: '9 to 5.' }], tables: [] } })),
    }));
    expect({ adInto: codeOf(out.adInto), kbInto: codeOf(out.kbInto), adNew: out.adNew, kbNew: out.kbNew }, `${why(out.adInto)} | ${why(out.kbInto)}`).toEqual({
      adInto: 'forbidden',
      kbInto: 'forbidden',
      adNew: 'ok',
      kbNew: 'ok',
    });
    expect(await adNow('Birch', ad), 'the ad template as it was').toEqual(adBefore);
    expect(await kbNow('Birch', kb), 'the knowledge base as it was').toEqual(kbBefore);
  });

  it('edit in Marketing and manage-settings in AI change each in place, keeping its id', async () => {
    const adId = await adTemplateIn('Birch', 'Whitening ad');
    const kbId = await knowledgeBaseIn('Birch', 'Prices FAQ');
    const out = await asLee({ marketing: ['view', 'create', 'edit'], ai: ['view', 'create', 'manage-settings'] }, async () => ({
      ad: await lee().call('ad-templates.copy', { name: `Renamed by Lee ${stamp}`, network: 'fake-ads', objective: 'leads', category: 'Orthodontist', definition: EMPTY_TREE, into: adId }),
      kb: await lee().call('knowledge-bases.copy', { name: `Changed by Lee ${stamp}`, definition: { sources: [{ kind: 'qa', question: 'Do you see children?', answer: 'Yes, from age three.' }], tables: [] }, into: kbId }),
    }));
    expect({ ad: codeOf(out.ad), kb: codeOf(out.kb) }, `${why(out.ad)} | ${why(out.kb)}`).toEqual({ ad: 'ok', kb: 'ok' });
    const adAfter = await adNow('Birch', adId);
    const kbAfter = await kbNow('Birch', kbId);
    expect({
      ad: [ok<Obj>(out.ad, 'the ad template changed')['id'] === adId, adAfter['name'], adAfter['category']],
      kb: [ok<Obj>(out.kb, 'the knowledge base changed')['id'] === kbId, kbAfter.sources.map((s) => s['question'])],
    }).toEqual({ ad: [true, `Renamed by Lee ${stamp}`, 'Orthodontist'], kb: [true, ['Do you see children?']] });
  });

  it("another Sub-account's into is not found, as an id that names nothing, and the template and the base are as they were", async () => {
    const adBefore = await adNow('Birch', ad);
    const kbBefore = await kbNow('Birch', kb);
    const acme = owner('Acme');
    const out = {
      ad: why(await acme.call('ad-templates.copy', { name: 'Taken', network: 'fake-ads', objective: 'leads', definition: EMPTY_TREE, into: ad })),
      adNothing: why(await acme.call('ad-templates.copy', { name: 'Taken', network: 'fake-ads', objective: 'leads', definition: EMPTY_TREE, into: newId() })),
      kb: why(await acme.call('knowledge-bases.copy', { name: 'Taken', definition: { sources: [], tables: [] }, into: kb })),
      kbNothing: why(await acme.call('knowledge-bases.copy', { name: 'Taken', definition: { sources: [], tables: [] }, into: newId() })),
    };
    expect(out.ad).toMatch(/^not_found/);
    expect(out.ad).toBe(out.adNothing);
    expect(out.kb).toMatch(/^not_found/);
    expect(out.kb).toBe(out.kbNothing);
    expect(await adNow('Birch', ad)).toEqual(adBefore);
    expect(await kbNow('Birch', kb)).toEqual(kbBefore);
  });
});

interface Copied {
  kind: string;
  sourceId: string;
  newId: string;
}
interface JobOut {
  jobId: string;
  status: string;
  entryId?: string | null;
  results: { subAccountId: string; status: string; copied: Copied[]; kept: { kind: string; name: string }[]; error: string | null; warnings?: string[] }[];
}

async function jobOf(started: Outcome, what: string): Promise<JobOut> {
  const { jobId } = ok<{ jobId: string }>(started, what);
  const job = ok<{ jobs: JobOut[] }>(await owner().call('snapshots.history.get', { jobId }), 'reading the job').jobs[0];
  if (!job) throw new Error(`${what}: the job ${jobId} is not in the history`);
  return job;
}

describe("the Owner's Snapshot update and Shared item push, which replace through into", () => {
  it('a Snapshot update replaces Cedar\'s course, knowledge base and ad template in place, nothing kept, failed or left out, and Cedar holds version 2', async () => {
    const acme = owner('Acme');
    const course = await makeCourse('Acme', 'Mobility');
    const kb = await knowledgeBaseIn('Acme', 'Front desk FAQ');
    const ad = await adTemplateIn('Acme', 'Spring ad');
    const snap = ok<{ id: string }>(
      await owner().call('snapshots.create', {
        name: `Copy into ${stamp}`,
        fromSubAccountId: sub('Acme'),
        items: [
          { kind: 'course', id: course.id },
          { kind: 'knowledge-base', id: kb },
          { kind: 'ad-template', id: ad },
        ],
      }),
      'the Snapshot',
    );
    const first = await jobOf(await owner().call('snapshots.apply', { id: snap.id, subAccountIds: [sub('Cedar')] }), 'applying it to Cedar');
    const firstCedar = first.results.find((r) => r.subAccountId === sub('Cedar'));
    const placed = (kind: string, sourceId: string): string => {
      const found = firstCedar?.copied.find((c) => c.kind === kind && c.sourceId === sourceId);
      if (!found) throw new Error(`no ${kind} placed in Cedar: ${JSON.stringify(firstCedar)}`);
      return found.newId;
    };
    const cedarCourse = placed('course', course.id);
    const cedarKb = placed('knowledge-base', kb);
    const cedarAd = placed('ad-template', ad);
    const cedarLessons = lessonIds(await courseNow('Cedar', cedarCourse));

    const firstModule = course.modules[0]?.id ?? '';
    ok(await acme.call('memberships.courses.update', { id: course.id, operations: [{ op: 'add-lesson', moduleId: firstModule, name: 'Cool down', kind: 'text', body: 'Slow walk.' }] }), "Acme's new lesson");
    ok(await acme.call('knowledge-bases.sources.add', { id: kb, sources: [{ kind: 'qa', question: 'Do you take walk-ins?', answer: 'Mornings only.' }] }), "Acme's new pair");
    ok(await acme.call('ad-templates.update', { id: ad, category: 'Orthodontist' }), "Acme's ad category");
    ok(await owner().call('snapshots.update', { id: snap.id }), 'version 2');
    const update = await jobOf(await owner().call('snapshots.update-applied', { id: snap.id, version: 2, subAccountIds: [sub('Cedar')] }), 'updating Cedar to version 2');
    const result = update.results.find((r) => r.subAccountId === sub('Cedar'));

    const courseAfter = await courseNow('Cedar', cedarCourse);
    expect({
      status: result?.status,
      error: result?.error ?? null,
      kept: result?.kept ?? [],
      warnings: result?.warnings ?? [],
      replaced: (result?.copied ?? []).map((c) => [c.kind, c.newId]).sort(),
    }).toEqual({
      status: 'done',
      error: null,
      kept: [],
      warnings: [],
      replaced: [
        ['ad-template', cedarAd],
        ['course', cedarCourse],
        ['knowledge-base', cedarKb],
      ],
    });
    expect({
      lessons: courseAfter.modules.flatMap((m) => m.lessons.map((l) => l.name)),
      keptLessons: cedarLessons.every((id) => lessonIds(courseAfter).includes(id)),
      questions: (await kbNow('Cedar', cedarKb)).sources.map((s) => s['question']).sort(),
      category: (await adNow('Cedar', cedarAd))['category'],
    }).toEqual({
      lessons: ['Welcome', 'Breathing', 'Cool down', 'Balance'],
      keptLessons: true,
      questions: ['Do you open on Sundays?', 'Do you take walk-ins?', 'Is there parking?'],
      category: 'Orthodontist',
    });
  });

  it("a Shared item's push of a Live AI agent carrying a knowledge base updates Acme's copy, which still answers from a base holding its sources", async () => {
    const birch = owner('Birch');
    const kb = await knowledgeBaseIn('Birch', 'Agent FAQ');
    const agent = ok<{ id: string }>(
      await birch.call('live-ai-agents.create', { name: `Front desk ${stamp}`, greeting: 'Welcome to the front desk.', instructions: { prompt: 'Answer questions about the clinic.' }, knowledgeBaseIds: [kb] }),
      "Birch's agent",
    );
    ok(await birch.call('live-ai-agents.publish', { id: agent.id }), "publishing Birch's agent");
    const shared = ok<{ sharedItemId: string; copies: { subAccountId: string; agentId: string }[] }>(
      await owner().call('live-ai-agents.share', { id: agent.id, fromSubAccountId: sub('Birch'), subAccountIds: [sub('Acme')] }),
      "linking Birch's agent to Acme",
    );
    const copyId = shared.copies.find((c) => c.subAccountId === sub('Acme'))?.agentId;
    if (copyId === undefined) throw new Error(`Acme got no copy: ${JSON.stringify(shared)}`);
    ok(await birch.call('live-ai-agents.update', { id: agent.id, instructions: { prompt: `Answer briefly and kindly ${stamp}.` } }), "changing Birch's agent");
    const source = ok<{ definition: unknown }>(await owner().call('shared-items.sources.get', { subAccountId: sub('Birch'), kind: 'live-ai-agent', objectId: agent.id }), 'the next version');
    const published = ok<{ push: { id: string } | null }>(await owner().call('shared-items.publish', { id: shared.sharedItemId, definition: source.definition }), 'publishing it');
    if (published.push === null) throw new Error('the publish started no push');
    const push = ok<{ results: { subAccountId: string; status: string; reason: string | null }[] }>(await owner().call('shared-items.pushes.get', { id: published.push.id }), 'reading the push');
    const copy = ok<{ instructions: { prompt: string }; knowledgeBaseIds: string[] }>(await owner('Acme').call('live-ai-agents.get', { id: copyId }), "Acme's copy");
    const bases = await Promise.all(copy.knowledgeBaseIds.map(async (id) => (await kbNow('Acme', id)).sources.map((s) => s['question']).sort()));
    expect({ push: push.results.find((r) => r.subAccountId === sub('Acme')), prompt: copy.instructions.prompt, bases }).toEqual({
      push: { subAccountId: sub('Acme'), status: 'updated', reason: null },
      prompt: `Answer briefly and kindly ${stamp}.`,
      bases: [['Do you open on Sundays?', 'Is there parking?']],
    });
  });
});

describe('a key with edit in Memberships', () => {
  const keyIn = async (rights: Rights): Promise<Driver> => {
    const made = ok<{ key: { id: string }; secret: string }>(
      await owner('Birch').call('keys.create', { name: `memberships ${stamp} ${++roles}`, kind: 'scoped', rights: Object.fromEntries(Object.entries(rights).map(([m, a]) => [m, [...a]])) }),
      "Birch's scoped key",
    );
    return h.app({ id: made.key.id, secret: made.secret }, { subAccount: 'Birch' }).driver('rest');
  };

  it('a scoped key holding view, create and edit in Memberships changes a course with memberships.courses.update and with memberships.courses.copy into alike', async () => {
    const course = await makeCourse('Birch', 'Key course');
    const key = await keyIn(COURSE_EDITOR);
    const out = {
      update: await key.call('memberships.courses.update', { id: course.id, name: `Renamed by the key ${stamp}` }),
      into: await key.call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }),
    };
    expect({ update: codeOf(out.update), into: codeOf(out.into) }, `${why(out.update)} | ${why(out.into)}`).toEqual({ update: 'ok', into: 'ok' });
    expect((await courseNow('Birch', course.id)).modules.map((m) => m.name)).toEqual(['Only module']);
  });

  it('a scoped key holding view and create in Memberships alone makes a new copy but is refused into, and the course is as it was', async () => {
    const course = await makeCourse('Birch', 'Key course two');
    const before = await courseNow('Birch', course.id);
    const key = await keyIn({ memberships: ['view', 'create'] });
    const out = {
      fresh: await key.call('memberships.courses.copy', { definition: REPLACEMENT, name: `Key's own ${stamp}` }),
      into: await key.call('memberships.courses.copy', { definition: EMPTY, into: course.id }),
    };
    expect({ fresh: codeOf(out.fresh), into: codeOf(out.into) }, `${why(out.fresh)} | ${why(out.into)}`).toEqual({ fresh: 'ok', into: 'forbidden' });
    expect(await courseNow('Birch', course.id)).toEqual(before);
  });
});

describe('undoing an into needs the right the into needed', () => {
  const CONTACTS: Rights = { contacts: ['view', 'edit'] };
  const COURSE_NO_EDIT: Rights = { ...CONTACTS, memberships: ['view', 'create', 'delete'] };
  const COURSE_WITH_EDIT: Rights = { ...CONTACTS, memberships: ['view', 'create', 'edit', 'delete'] };
  const AD_NO_EDIT: Rights = { ...CONTACTS, marketing: ['view', 'create', 'delete'] };
  const AD_WITH_EDIT: Rights = { ...CONTACTS, marketing: ['view', 'create', 'edit', 'delete'] };
  const KB_NO_SETTINGS: Rights = { ...CONTACTS, ai: ['view', 'create', 'edit', 'delete'] };
  const KB_WITH_SETTINGS: Rights = { ...CONTACTS, ai: ['view', 'create', 'edit', 'delete', 'manage-settings'] };

  const outline = async (place: string, id: string): Promise<string[]> => (await courseNow(place, id)).modules.map((m) => m.name);
  const lessonsOf = async (place: string, id: string): Promise<string[]> => (await courseNow(place, id)).modules.flatMap((m) => m.lessons.map((l) => l.name));
  const undosOf = async (entryId: string): Promise<number> =>
    Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE undo_of = $1', [entryId])).rows[0]?.n ?? 0);
  const needsOf = async (entryId: string): Promise<unknown[]> =>
    (await h.pools.admin.query<{ needs: unknown }>('SELECT DISTINCT needs::text AS needs FROM activity_log_lines WHERE entry_id = $1 AND needs IS NOT NULL', [entryId])).rows.map((r) => r.needs);

  async function ownersAdInto(name: string): Promise<{ id: string; before: Obj; entryId: string }> {
    const id = await adTemplateIn('Birch', name);
    const before = await adNow('Birch', id);
    ok(
      await owner('Birch').call('ad-templates.copy', { name: `Changed by the Owner ${stamp}`, network: 'fake-ads', objective: 'leads', category: 'Orthodontist', definition: EMPTY_TREE, into: id }),
      'the Owner changing the ad template through into',
    );
    return { id, before, entryId: await newestEntry('ad-templates.copy', 'Birch') };
  }

  it("undoing the Owner's ad-templates.copy with into is refused a Role with create and delete but not edit in Marketing: forbidden, no undo written, the template as the into left it", async () => {
    const { id, entryId } = await ownersAdInto('Undo ad');
    const changed = await adNow('Birch', id);
    const out = await asLee(AD_NO_EDIT, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), undos: await undosOf(entryId), template: await adNow('Birch', id) }, why(out)).toEqual({ code: 'forbidden', undos: 0, template: changed });
  });

  it("undoing the Owner's ad-templates.copy with into is allowed a Role with edit in Marketing, which puts the template's name and category back", async () => {
    const { id, before, entryId } = await ownersAdInto('Undo ad two');
    const out = await asLee(AD_WITH_EDIT, async () => lee().call('activity-log.undo', { entryId }));
    const after = await adNow('Birch', id);
    expect({ code: codeOf(out), name: after['name'], category: after['category'] }, why(out)).toEqual({ code: 'ok', name: before['name'], category: before['category'] });
  });

  async function ownersKbInto(name: string): Promise<{ id: string; entryId: string }> {
    const id = await knowledgeBaseIn('Birch', name);
    ok(
      await owner('Birch').call('knowledge-bases.copy', {
        name: `Changed by the Owner ${stamp}`,
        definition: { sources: [{ kind: 'qa', question: 'Do you see children?', answer: 'Yes, from age three.' }], tables: [] },
        into: id,
      }),
      'the Owner changing the knowledge base through into',
    );
    return { id, entryId: await newestEntry('knowledge-bases.copy', 'Birch') };
  }
  const questions = async (id: string): Promise<unknown[]> => (await kbNow('Birch', id)).sources.map((s) => s['question']).sort();

  it("undoing the Owner's knowledge-bases.copy with into is refused a Role with create, edit and delete but not manage-settings in AI: forbidden, no undo written, the base as the into left it", async () => {
    const { id, entryId } = await ownersKbInto('Undo FAQ');
    const out = await asLee(KB_NO_SETTINGS, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), undos: await undosOf(entryId), questions: await questions(id) }, why(out)).toEqual({ code: 'forbidden', undos: 0, questions: ['Do you see children?'] });
  });

  it("undoing the Owner's knowledge-bases.copy with into is allowed a Role with manage-settings in AI, which puts the base's sources back", async () => {
    const { id, entryId } = await ownersKbInto('Undo FAQ two');
    const out = await asLee(KB_WITH_SETTINGS, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), questions: await questions(id) }, why(out)).toEqual({ code: 'ok', questions: ['Do you open on Sundays?', 'Is there parking?'] });
  });

  async function ownersIntoUndone(name: string): Promise<{ course: Course; undoId: string }> {
    const course = await makeCourse('Birch', name);
    ok(await owner('Birch').call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }), "the Owner replacing the course's outline");
    const entryId = await newestEntry('memberships.courses.copy', 'Birch');
    const undo = ok<{ entryId: string }>(await owner('Birch').call('activity-log.undo', { entryId }), 'the Owner undoing it');
    return { course, undoId: undo.entryId };
  }

  it("undoing the Owner's undo of a copy with into, which puts the replaced outline back, is refused a Role with create and delete but not edit in Memberships: forbidden, no undo written, the old outline stays", async () => {
    const { course, undoId } = await ownersIntoUndone('Redo yoga');
    expect(await outline('Birch', course.id), 'the undo put the old outline back').toEqual(['Start here', 'Going further']);
    const out = await asLee(COURSE_NO_EDIT, async () => lee().call('activity-log.undo', { entryId: undoId }));
    expect({ code: codeOf(out), undos: await undosOf(undoId), outline: await outline('Birch', course.id) }, why(out)).toEqual({ code: 'forbidden', undos: 0, outline: ['Start here', 'Going further'] });
  });

  it("undoing the Owner's undo of a copy with into is allowed a Role with edit in Memberships (and delete in Contacts, below), and the replaced outline is back", async () => {
    const { course, undoId } = await ownersIntoUndone('Redo yoga two');
    const out = await asLee({ ...COURSE_WITH_EDIT, contacts: ['view', 'edit', 'delete'] }, async () => lee().call('activity-log.undo', { entryId: undoId }));
    expect({ code: codeOf(out), outline: await outline('Birch', course.id) }, why(out)).toEqual({ code: 'ok', outline: ['Only module'] });
  });

  it("regression: undoing the Owner's undo of a copy with into, which trashes the old modules and lessons again, is allowed a Role with create, edit and delete in Memberships without delete in Contacts", async () => {
    const { course, undoId } = await ownersIntoUndone('Redo yoga three');
    const out = await asLee(COURSE_WITH_EDIT, async () => lee().call('activity-log.undo', { entryId: undoId }));
    expect({ code: codeOf(out), outline: await outline('Birch', course.id) }, why(out)).toEqual({ code: 'ok', outline: ['Only module'] });
  });

  it("regression: undoing the Owner's undo of a copy with into, which trashes the old modules and lessons again, is refused a Role with create and edit but not delete in Memberships, whatever it may do in Contacts", async () => {
    const { course, undoId } = await ownersIntoUndone('Redo yoga four');
    const out = await asLee({ memberships: ['view', 'create', 'edit'], contacts: ['view', 'edit', 'delete'] }, async () => lee().call('activity-log.undo', { entryId: undoId }));
    expect({ code: codeOf(out), undos: await undosOf(undoId), outline: await outline('Birch', course.id) }, why(out)).toEqual({ code: 'forbidden', undos: 0, outline: ['Start here', 'Going further'] });
  });

  it("Lee's own copy with into, made while he could edit, is refused his undo once his Role no longer allows edit in Memberships: forbidden, no undo written, the replaced outline stays", async () => {
    const course = await makeCourse('Birch', 'Own yoga');
    const made = await asLee(COURSE_WITH_EDIT, async () => lee().call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }));
    expect(codeOf(made), why(made)).toBe('ok');
    const entryId = await newestEntry('memberships.courses.copy', 'Birch');
    const out = await asLee(COURSE_NO_EDIT, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), undos: await undosOf(entryId), outline: await outline('Birch', course.id) }, why(out)).toEqual({ code: 'forbidden', undos: 0, outline: ['Only module'] });
  });

  it('Lee undoes his own copy with into while his Role still allows edit in Memberships, and the old outline is back', async () => {
    const course = await makeCourse('Birch', 'Own yoga two');
    const out = await asLee(COURSE_WITH_EDIT, async () => {
      ok(await lee().call('memberships.courses.copy', { definition: REPLACEMENT, into: course.id }), "Lee replacing the course's outline");
      const entryId = await newestEntry('memberships.courses.copy', 'Birch');
      return lee().call('activity-log.undo', { entryId });
    });
    expect({ code: codeOf(out), outline: await outline('Birch', course.id) }, why(out)).toEqual({ code: 'ok', outline: ['Start here', 'Going further'] });
  });

  async function snapshotUpdateInBirch(name: string): Promise<{ birchCourse: string; entryId: string }> {
    const course = await makeCourse('Acme', name);
    const snap = ok<{ id: string }>(await owner().call('snapshots.create', { name: `Undo into ${name} ${stamp}`, fromSubAccountId: sub('Acme'), items: [{ kind: 'course', id: course.id }] }), 'the Snapshot');
    const first = await jobOf(await owner().call('snapshots.apply', { id: snap.id, subAccountIds: [sub('Birch')] }), 'applying it to Birch');
    const birchCourse = first.results.find((r) => r.subAccountId === sub('Birch'))?.copied.find((c) => c.kind === 'course' && c.sourceId === course.id)?.newId;
    if (birchCourse === undefined) throw new Error(`no course placed in Birch: ${JSON.stringify(first)}`);
    ok(
      await owner('Acme').call('memberships.courses.update', { id: course.id, operations: [{ op: 'add-lesson', moduleId: course.modules[0]?.id ?? '', name: 'Cool down', kind: 'text', body: 'Slow walk.' }] }),
      "Acme's new lesson",
    );
    ok(await owner().call('snapshots.update', { id: snap.id }), 'version 2');
    const update = await jobOf(await owner().call('snapshots.update-applied', { id: snap.id, version: 2, subAccountIds: [sub('Birch')] }), 'bringing Birch up to version 2');
    const result = update.results.find((r) => r.subAccountId === sub('Birch'));
    if (result?.status !== 'done' || !update.entryId) throw new Error(`the update did not land in Birch or names no entry: ${JSON.stringify(update)}`);
    expect(await lessonsOf('Birch', birchCourse), 'the update reached Birch').toContain('Cool down');
    return { birchCourse, entryId: update.entryId };
  }

  const SNAPSHOT_NO_EDIT: Rights = { ...COURSE_NO_EDIT, snapshots: ['view', 'create', 'edit', 'delete'] };
  const SNAPSHOT_WITH_EDIT: Rights = { ...COURSE_WITH_EDIT, snapshots: ['view', 'create', 'edit', 'delete'] };

  it("the job step's into keeps edit in Memberships on the update's entry, and undoing the update at Account scope is refused a Role without it: forbidden, no undo written, Birch's course as updated", async () => {
    const { birchCourse, entryId } = await snapshotUpdateInBirch('Undo mobility');
    const needs = await needsOf(entryId);
    const out = await asLee(SNAPSHOT_NO_EDIT, async () => rest('Lee').call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), undos: await undosOf(entryId), coolDown: (await lessonsOf('Birch', birchCourse)).includes('Cool down') }, `${why(out)} | needs ${JSON.stringify(needs)}`).toEqual({
      code: 'forbidden',
      undos: 0,
      coolDown: true,
    });
  });

  it("regression: undoing the Owner's sites.projects.copy with into, which replaced a website's draft, is refused a Role with create and delete but not edit in Sites", async () => {
    const site = ok<{ id: string }>(await owner('Birch').call('sites.projects.copy', { templateId: 'local-business', name: `Undo site ${stamp}` }), 'a website in Birch');
    ok(await owner('Birch').call('sites.projects.copy', { templateId: 'local-business', into: site.id }), "the Owner replacing the website's draft through into");
    const entryId = await newestEntry('sites.projects.copy', 'Birch');
    const out = await asLee({ ...CONTACTS, sites: ['view', 'create', 'delete'] }, async () => lee().call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), undos: await undosOf(entryId) }, why(out)).toEqual({ code: 'forbidden', undos: 0 });
  });

  it("undoing the Snapshot update at Account scope is allowed the same Role with edit in Memberships, and Birch's course is as version 1 left it", async () => {
    const { birchCourse, entryId } = await snapshotUpdateInBirch('Undo mobility two');
    const out = await asLee(SNAPSHOT_WITH_EDIT, async () => rest('Lee').call('activity-log.undo', { entryId }));
    expect({ code: codeOf(out), lessons: await lessonsOf('Birch', birchCourse) }, why(out)).toEqual({ code: 'ok', lessons: ['Welcome', 'Breathing', 'Balance'] });
  });
});

it('an identical knowledge-base copy under a fresh operation keeps the sources and the Activity log intact', async () => {
  const d = owner('Birch');
  const name = 'Opening times at the Willow studio';
  const definition = { sources: [{ kind: 'text', name: 'Desk hours', text: 'Tuesday to Friday, ten to six.' }], tables: [] };
  const first = ok<{ id: string }>(await d.call('knowledge-bases.copy', { name, definition }), 'create the source base');
  const read = () => d.call('knowledge-bases.get', { id: first.id });
  const stored = ok(await read(), 'read the saved source');
  const entryIds = async () => (await h.pools.migrator.query<{ id: string }>(
    'SELECT id FROM activity_log WHERE sub_account_id=$1 AND action=$2 ORDER BY at,id', [sub('Birch'), 'knowledge-bases.copy'],
  )).rows.map((row) => row.id);
  const before = await entryIds();
  const calls = h.fakes.ai.calls.length;
  const repeated = ok<{ id: string }>(await d.call('knowledge-bases.copy', { name, definition, into: first.id }, { operationId: newId() }), 'apply its current definition again');
  expect(repeated.id).toBe(first.id);
  expect(ok(await read(), 'read the source after repeat')).toEqual(stored);
  expect(await entryIds()).toEqual(before);
  expect(h.fakes.ai.calls).toHaveLength(calls);
  ok(await d.call('knowledge-bases.copy', { name: 'Winter studio hours', definition, into: first.id }), 'rename the base through copy');
  const added = (await entryIds()).filter((id) => !before.includes(id));
  expect(added).toHaveLength(1);
  ok(await d.call('activity-log.undo', { entryId: added[0] }), 'undo the changed name');
  expect((await kbNow('Birch', first.id)).name).toBe(name);
});
