// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness, Outcome } from '../src/index.ts';
import { ADMIN, OWNER, code, entryOf, ok, rest, said, userId } from './attack-calendars.ts';
import { bootRecords } from './attack-records.ts';
import {
  as,
  burst,
  call,
  contactMerge,
  deadlocks,
  deadlocksSince,
  flat,
  h,
  job,
  letting,
  lockWaits,
  LONG,
  made,
  offsets,
  parked,
  pause,
  person,
  queuedOn,
  ROUNDS,
  send,
  sorted,
  TAG,
  tally,
  task,
  taskRow,
  type TaskRow,
  tasksLinking,
  trashed,
  waitersReach,
} from './attack-tasks-link-races.ts';
const DAY = 86_400_000;
const FIRMS = ['Marlow Estates', 'Quayside Property', 'Northgate Lettings', 'Alder & Finch Homes', 'Riverbank Holdings', 'Copperfield Residential', 'Saltmarsh Developments', 'Larkspur Living'];
const FIRM_FORMS = ['Ltd', 'Holdings', 'Group', 'Partners', 'Trust', 'Associates'];
let firms = 0;

async function firm(): Promise<string> {
  const n = firms++;
  const name = `${FIRMS[n % FIRMS.length] ?? 'Marlow Estates'} ${FIRM_FORMS[Math.floor(n / FIRMS.length) % FIRM_FORMS.length] ?? 'Ltd'}`;
  return ok<{ id: string }>(await rest(h, OWNER).call('companies.create', { name }), `adding the company ${name}`).id;
}

async function companyMerge(keepId: string, mergeId: string): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER).call('companies.merge.preview', { keepId, mergeId }), 'previewing the company merge').id;
}

async function project(extra: Record<string, unknown> = {}): Promise<string> {
  return ok<{ id: string }>(await rest(h, ADMIN).call('projects.create', { name: `Refurbishment of ${flat()}`, ...extra }), 'adding a Project').id;
}

let template: string | null = null;
async function moveIn(): Promise<string> {
  if (!template) {
    template = ok<{ id: string }>(
      await rest(h, ADMIN).call('projects.templates.create', {
        name: `Tenant move-in ${TAG}`,
        definition: {
          roles: ['lettings negotiator'],
          tasks: [
            { title: 'Reference checks', dueAfterDays: 1, role: 'lettings negotiator', parent: null, waitsOn: [], status: 'To do' },
            { title: 'Hand over the keys', dueAfterDays: 7, role: 'lettings negotiator', parent: null, waitsOn: [0], status: 'To do' },
          ],
        },
      }),
      'making the move-in template',
    ).id;
  }
  return template;
}

async function projectRecord(id: string): Promise<string | null> {
  return (await h.pools.admin.query<{ record_id: string | null }>('SELECT record_id FROM projects WHERE id = $1', [id])).rows[0]?.record_id ?? null;
}

async function projectMembers(id: string): Promise<string[]> {
  return [...((await h.pools.admin.query<{ member_ids: string[] }>('SELECT member_ids FROM projects WHERE id = $1', [id])).rows[0]?.member_ids ?? [])].sort();
}

async function projectsFor(id: string): Promise<string[]> {
  return (await h.pools.admin.query<{ id: string }>('SELECT id FROM projects WHERE record_id = $1 ORDER BY id', [id])).rows.map((r) => r.id);
}

async function seriesRecords(id: string, on: Harness = h): Promise<string[]> {
  return [...((await on.pools.admin.query<{ record_ids: string[] }>('SELECT record_ids FROM task_series WHERE id = $1', [id])).rows[0]?.record_ids ?? [])].sort();
}

describe('a Task linked to a Company and its Opportunity as the Company is merged or moved to the trash', () => {
  it('fired at once against companies.merge.apply: tasks.create and tasks.update on the kept Company and the Opportunity, or refused; nothing on the merged Company', async () => {
    const broken = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const keep = await firm();
      const merged = await firm();
      const opportunityId = await letting({ companyId: merged });
      const existing = await task();
      const previewId = await companyMerge(keep, merged);
      const [a, b] = offsets(round);
      const [applied, created, updated] = await burst('company merge against a Task on the Company and its letting', [
        call(OWNER, 'companies.merge.apply', { previewId }, a),
        call(ADMIN, 'tasks.create', { title: job(), recordIds: [opportunityId, merged] }, b),
        call(ADMIN, 'tasks.update', { id: existing, recordIds: [merged, opportunityId] }, b),
      ]);
      expect(code(applied as Outcome), said(applied as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(created as Outcome));
      expect(['ok', 'not_found']).toContain(code(updated as Outcome));
      seen.push(`${code(created as Outcome)}/${code(updated as Outcome)}`);
      const newOne = made(created as Outcome);
      expect({ round, created: newOne ? (await taskRow(newOne))?.recordIds : 'refused', updated: (await taskRow(existing))?.recordIds, onMerged: await tasksLinking(merged), letting: await trashed(opportunityId) }).toEqual({
        round,
        created: newOne ? sorted([keep, opportunityId]) : 'refused',
        updated: code(updated as Outcome) === 'ok' ? sorted([keep, opportunityId]) : [],
        onMerged: [],
        letting: false,
      });
    }
    tally.natural['company merge against a Task'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('fired at once against companies.delete: tasks.create and tasks.update are refused as not found, or stand linked to the Company and its Opportunity as a Task linked just before the delete does', async () => {
    const firstFirm = await firm();
    const firstLetting = await letting({ companyId: firstFirm });
    const linked = await task([firstFirm, firstLetting]);
    ok(await rest(h, OWNER).call('companies.delete', { id: firstFirm }), 'moving the Company to the trash');
    const normal = await taskRow(linked);
    expect({ links: normal?.recordIds, taskTrashed: normal?.trashed, letting: await trashed(firstLetting) }).toEqual({ links: sorted([firstFirm, firstLetting]), taskTrashed: false, letting: true });
    const broken = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const company = await firm();
      const opportunityId = await letting({ companyId: company });
      const existing = await task();
      const [a, b] = offsets(round);
      const [gone, created, updated] = await burst('company delete against a Task on the Company and its letting', [
        call(OWNER, 'companies.delete', { id: company }, a),
        call(ADMIN, 'tasks.create', { title: job(), recordIds: [company, opportunityId] }, b),
        call(ADMIN, 'tasks.update', { id: existing, recordIds: [opportunityId, company] }, b),
      ]);
      expect(code(gone as Outcome), said(gone as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(created as Outcome));
      expect(['ok', 'not_found']).toContain(code(updated as Outcome));
      seen.push(`${code(created as Outcome)}/${code(updated as Outcome)}`);
      const newOne = made(created as Outcome);
      expect({ round, created: newOne ? (await taskRow(newOne))?.recordIds : 'refused', updated: (await taskRow(existing))?.recordIds, companyGone: await trashed(company), letting: await trashed(opportunityId) }).toEqual({
        round,
        created: newOne ? sorted([company, opportunityId]) : 'refused',
        updated: code(updated as Outcome) === 'ok' ? sorted([company, opportunityId]) : [],
        companyGone: true,
        letting: true,
      });
    }
    tally.natural['company delete against a Task'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven both ways: a company merge waits for a Task that holds the Company and carries it over; a Task that meets a company merge or delete under way waits, then is refused', async () => {
    {
      const keep = await firm();
      const merged = await firm();
      const opportunityId = await letting({ companyId: merged });
      const previewId = await companyMerge(keep, merged);
      const title = job();
      const met = await parked({ table: 'tasks', match: { title } }, call(ADMIN, 'tasks.create', { title, recordIds: [merged, opportunityId] }), call(OWNER, 'companies.merge.apply', { previewId }));
      expect({ waited: met.waited, created: code(met.first), merged: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, created: 'ok', merged: 'ok', deadlocks: 0 });
      expect({ links: (await taskRow(made(met.first) ?? ''))?.recordIds, onMerged: await tasksLinking(merged) }).toEqual({ links: sorted([keep, opportunityId]), onMerged: [] });
    }
    {
      const keep = await firm();
      const merged = await firm();
      const opportunityId = await letting({ companyId: merged });
      const previewId = await companyMerge(keep, merged);
      const met = await parked({ table: 'records', match: { id: merged } }, call(OWNER, 'companies.merge.apply', { previewId }), call(ADMIN, 'tasks.create', { title: job(), recordIds: [merged, opportunityId] }));
      expect({ waited: met.waited, merged: code(met.first), created: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, merged: 'ok', created: 'not_found', deadlocks: 0 });
      expect(await tasksLinking(merged)).toEqual([]);
    }
    {
      const company = await firm();
      const opportunityId = await letting({ companyId: company });
      const met = await parked({ table: 'records', match: { id: company } }, call(OWNER, 'companies.delete', { id: company }), call(ADMIN, 'tasks.create', { title: job(), recordIds: [opportunityId, company] }));
      expect({ waited: met.waited, deleted: code(met.first), created: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, deleted: 'ok', created: 'not_found', deadlocks: 0 });
      expect(await tasksLinking(company)).toEqual([]);
    }
  }, LONG);

  it('regression: driven: a company merge queued ahead of a Task naming both Companies, the kept id above the merged: both answered, no deadlock broken', async () => {
    const merged = await firm();
    const keep = await firm();
    expect(keep > merged).toBe(true);
    const previewId = await companyMerge(keep, merged);
    const met = await queuedOn(keep, send(call(OWNER, 'companies.merge.apply', { previewId })), send(call(ADMIN, 'tasks.create', { title: job(), recordIds: [keep, merged] })));
    tally.natural['company merge queued ahead of a Task naming both Companies'] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), create: code(met.second) });
    expect({ queued: met.waited, merge: code(met.first), create: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', create: 'not_found', deadlocks: 0 });
  }, LONG);

  it('driven: a Task naming both Companies of a merge, either id order, queued either way round: all answered, no deadlock broken', async () => {
    const seen: Record<string, string> = {};
    for (const order of ['kept above', 'kept below'] as const) {
      for (const first of ['merge', 'task'] as const) {
        const a = await firm();
        const b = await firm();
        const [keep, merged] = order === 'kept above' ? [b, a] : [a, b];
        const lower = a < b ? a : b;
        const previewId = await companyMerge(keep, merged);
        const merge = send(call(OWNER, 'companies.merge.apply', { previewId }));
        const create = send(call(ADMIN, 'tasks.create', { title: job(), recordIds: [keep, merged] }));
        const met = first === 'merge' ? await queuedOn(lower, merge, create) : await queuedOn(lower, create, merge);
        const [mergeOut, taskOut] = first === 'merge' ? [met.first, met.second] : [met.second, met.first];
        seen[`${order}, ${first} first`] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(mergeOut), task: code(taskOut) });
        const newOne = made(taskOut);
        expect({ order, first, queued: met.waited, merge: code(mergeOut), task: code(taskOut), deadlocks: met.deadlocks, links: newOne ? (await taskRow(newOne))?.recordIds : 'refused' }, `${said(mergeOut)} / ${said(taskOut)}`).toEqual({
          order,
          first,
          queued: true,
          merge: 'ok',
          task: first === 'merge' ? 'not_found' : 'ok',
          deadlocks: 0,
          links: first === 'merge' ? 'refused' : [keep],
        });
      }
    }
    tally.natural['a Task naming both Companies of a merge'] = JSON.stringify(seen);
  }, LONG);
});

describe("a Project's Record as it is merged or moved to the trash", () => {
  it('regression: after a merge of a Contact, the Projects for it are for the kept Contact', async () => {
    const keep = await person();
    const merged = await person();
    const created = await project({ recordId: merged.id });
    const updated = await project();
    ok(await rest(h, ADMIN).call('projects.update', { id: updated, recordId: merged.id }), 'setting the Project for the Contact');
    const fromTemplate = ok<{ project: { id: string } }>(await rest(h, ADMIN).call('projects.create-from-template', { templateId: await moveIn(), name: `Move-in at ${flat()}`, recordId: merged.id }), 'a move-in Project').project.id;
    ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: await contactMerge(keep, merged) }), 'merging the Contact');
    expect({ created: await projectRecord(created), updated: await projectRecord(updated), fromTemplate: await projectRecord(fromTemplate), onMerged: await projectsFor(merged.id) }).toEqual({
      created: keep.id,
      updated: keep.id,
      fromTemplate: keep.id,
      onMerged: [],
    });
  }, LONG);

  it('an undo of the merge puts the Projects, series and Tasks back on the merged Contact', async () => {
    const keep = await person();
    const merged = await person();
    const created = await project({ recordId: merged.id });
    const fromTemplate = ok<{ project: { id: string } }>(await rest(h, ADMIN).call('projects.create-from-template', { templateId: await moveIn(), name: `Move-in at ${flat()}`, recordId: merged.id }), 'a move-in Project').project.id;
    const recurrence = { rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: new Date(h.clock.now() + 7 * DAY).toISOString().slice(0, 10), startsAt: '09:00' };
    const series = ok<{ id: string }>(await rest(h, ADMIN).call('tasks.recurrences.create', { title: `Weekly viewing round-up for ${flat()}`, recordIds: [merged.id], recurrence }), 'a series').id;
    const bothSeries = ok<{ id: string }>(await rest(h, ADMIN).call('tasks.recurrences.create', { title: `Joint tenancy review for ${flat()}`, recordIds: [keep.id, merged.id], recurrence }), 'a series on both').id;
    const linked = await task([merged.id]);
    const bothTask = await task([merged.id, keep.id]);
    ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: await contactMerge(keep, merged) }), 'merging the Contact');
    const state = async () => ({
      created: await projectRecord(created),
      fromTemplate: await projectRecord(fromTemplate),
      series: await seriesRecords(series),
      bothSeries: await seriesRecords(bothSeries),
      task: (await taskRow(linked))?.recordIds,
      bothTask: (await taskRow(bothTask))?.recordIds,
    });
    expect(await state(), 'after the merge').toEqual({ created: keep.id, fromTemplate: keep.id, series: [keep.id], bothSeries: [keep.id], task: [keep.id], bothTask: [keep.id] });
    const undone = ok<{ conflicts?: unknown[] }>(await rest(h, OWNER).call('activity-log.undo', { entryId: await entryOf(h, 'contacts.merge.apply', keep.id) }), 'undoing the merge');
    expect({ conflicts: undone.conflicts ?? [], mergedBack: await trashed(merged.id) }).toEqual({ conflicts: [], mergedBack: false });
    expect(await state(), 'after the undo').toEqual({
      created: merged.id,
      fromTemplate: merged.id,
      series: [merged.id],
      bothSeries: sorted([keep.id, merged.id]),
      task: [merged.id],
      bothTask: sorted([keep.id, merged.id]),
    });
  }, LONG);

  it('driven: projects.create, projects.update and projects.create-from-template that meet a merge under way wait, then find the Contact gone (not_found); a merge waits for projects.update that holds the Contact', async () => {
    const templateId = await moveIn();
    const others: [string, (contactId: string) => Promise<Record<string, unknown>>][] = [
      ['projects.create', (contactId) => Promise.resolve({ name: `Refurbishment of ${flat()}`, recordId: contactId })],
      ['projects.update', async (contactId) => ({ id: await project(), recordId: contactId })],
      ['projects.create-from-template', (contactId) => Promise.resolve({ templateId, name: `Move-in at ${flat()}`, recordId: contactId })],
    ];
    for (const [tool, input] of others) {
      const keep = await person();
      const merged = await person();
      const previewId = await contactMerge(keep, merged);
      const met = await parked({ table: 'records', match: { id: merged.id } }, call(OWNER, 'contacts.merge.apply', { previewId }), call(ADMIN, tool, await input(merged.id)));
      expect({ tool, waited: met.waited, merged: code(met.first), project: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ tool, waited: true, merged: 'ok', project: 'not_found', deadlocks: 0 });
      expect({ tool, onMerged: await projectsFor(merged.id) }).toEqual({ tool, onMerged: [] });
    }
    const keep = await person();
    const merged = await person();
    const existing = await project();
    const previewId = await contactMerge(keep, merged);
    const met = await parked({ table: 'projects', match: { id: existing } }, call(ADMIN, 'projects.update', { id: existing, recordId: merged.id }), call(OWNER, 'contacts.merge.apply', { previewId }));
    expect({ waited: met.waited, updated: code(met.first), merged: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, updated: 'ok', merged: 'ok', deadlocks: 0 });
  }, LONG);

  it('fired at once against a trash move: the three Project writes are refused as not found, or stand for the Contact in the trash as a Project made just before does; driven, a write that meets the trash move under way is refused', async () => {
    const templateId = await moveIn();
    const broken = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const who = await person();
      const existing = await project();
      const [a, b] = offsets(round);
      const [gone, created, updated, fromTemplate] = await burst('trash against the Project writes', [
        call(OWNER, 'contacts.delete', { id: who.id }, a),
        call(ADMIN, 'projects.create', { name: `Refurbishment of ${flat()}`, recordId: who.id }, b),
        call(ADMIN, 'projects.update', { id: existing, recordId: who.id }, b),
        call(ADMIN, 'projects.create-from-template', { templateId, name: `Move-in at ${flat()}`, recordId: who.id }, b),
      ]);
      expect(code(gone as Outcome)).toBe('ok');
      const outcomes = [created, updated, fromTemplate].map((o) => code(o as Outcome));
      for (const o of outcomes) expect(['ok', 'not_found']).toContain(o);
      seen.push(outcomes.join('/'));
      const templated = fromTemplate !== undefined && fromTemplate.ok ? (fromTemplate.data as { project: { id: string } }).project.id : null;
      const ids = [made(created as Outcome), code(updated as Outcome) === 'ok' ? existing : null, templated].filter((id): id is string => id !== null);
      expect({ round, onTheContact: await projectsFor(who.id), updated: await projectRecord(existing) }).toEqual({ round, onTheContact: sorted(ids), updated: code(updated as Outcome) === 'ok' ? who.id : null });
    }
    tally.natural['trash against the Project writes'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
    const who = await person();
    const met = await parked({ table: 'records', match: { id: who.id } }, call(OWNER, 'contacts.delete', { id: who.id }), call(ADMIN, 'projects.create', { name: `Refurbishment of ${flat()}`, recordId: who.id }));
    expect({ waited: met.waited, trashed: code(met.first), created: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, trashed: 'ok', created: 'not_found', deadlocks: 0 });
  }, LONG);
});

describe('a repeating Task series linking a Contact as the Contact is merged or moved to the trash', () => {
  const recurrence = () => ({ rule: 'FREQ=WEEKLY;BYDAY=MO', timeZone: 'Europe/London', startsOn: new Date(h.clock.now() + 7 * DAY).toISOString().slice(0, 10), startsAt: '09:00' });

  it('driven: tasks.recurrences.create with recordIds that meets a merge under way waits, then finds the Contact gone (not_found)', async () => {
    const keep = await person();
    const merged = await person();
    const previewId = await contactMerge(keep, merged);
    const met = await parked(
      { table: 'records', match: { id: merged.id } },
      call(OWNER, 'contacts.merge.apply', { previewId }),
      call(ADMIN, 'tasks.recurrences.create', { title: `Monthly rent check for ${flat()}`, recordIds: [merged.id], recurrence: recurrence() }),
    );
    expect({ waited: met.waited, merged: code(met.first), series: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, merged: 'ok', series: 'not_found', deadlocks: 0 });
  }, LONG);

  it('regression: after a merge of a Contact, a series that linked it links the kept Contact', async () => {
    const keep = await person();
    const merged = await person();
    const series = ok<{ id: string }>(await rest(h, ADMIN).call('tasks.recurrences.create', { title: `Weekly viewing round-up for ${flat()}`, recordIds: [merged.id], recurrence: recurrence() }), 'a series').id;
    ok(await rest(h, OWNER).call('contacts.merge.apply', { previewId: await contactMerge(keep, merged) }), 'merging the Contact');
    expect(await seriesRecords(series)).toEqual([keep.id]);
  }, LONG);

  it('regression: driven: tasks.recurrences.create from a Task that meets a merge of its Contact under way waits for it, and links the kept Contact or is refused', async () => {
    const keep = await person();
    const merged = await person();
    const from = await task([merged.id]);
    const previewId = await contactMerge(keep, merged);
    const met = await parked({ table: 'records', match: { id: merged.id } }, call(OWNER, 'contacts.merge.apply', { previewId }), call(ADMIN, 'tasks.recurrences.create', { taskId: from, recurrence: recurrence() }));
    tally.natural['series from a Task against a merge under way'] = JSON.stringify({ waited: met.waited, series: said(met.second).slice(0, 300) });
    const series = made(met.second);
    expect({ merged: code(met.first), waited: met.waited, links: series ? await seriesRecords(series) : 'refused' }).toEqual({ merged: 'ok', waited: true, links: series ? [keep.id] : 'refused' });
  }, LONG);

  it('regression: tasks.recurrences.create from a Task linked to a Contact in the trash links no Record in the trash, as with recordIds', async () => {
    const who = await person();
    const from = await task([who.id]);
    ok(await rest(h, OWNER).call('contacts.delete', { id: who.id }), 'moving the Contact to the trash');
    const named = await rest(h, ADMIN).call('tasks.recurrences.create', { title: `Quarterly inspection of ${flat()}`, recordIds: [who.id], recurrence: recurrence() });
    expect(code(named), 'guard: naming the Contact in the trash is refused').toBe('not_found');
    const copied = await rest(h, ADMIN).call('tasks.recurrences.create', { taskId: from, recurrence: recurrence() });
    expect(code(copied), said(copied)).toBe('not_found');
  }, LONG);
});

describe('two updates of one Task at once, one linking the Task itself, its private Project or its subtask', () => {
  const sam = () => userId(h, 'Sam');

  it('fired at once: no lost update, no deadlock broken', async () => {
    const broken: Record<string, number> = {};
    for (let round = 0; round < ROUNDS; round++) {
      const privateProject = await project({ private: true });
      const parent = await task([], { projectId: privateProject });
      const sub = await task([], { parentId: parent });
      const title = `Re-let ${flat()}`;
      const cases: [string, string[], Record<string, unknown>, (row: TaskRow) => Record<string, unknown>, Record<string, unknown>][] = [
        ['itself', [parent], { title }, (row) => ({ title: row.title }), { title }],
        ['its private Project', [privateProject], { assigneeIds: [sam()] }, (row) => ({ assignees: row.assigneeIds }), { assignees: [sam()] }],
        ['its subtask', [sub], { priority: 'high' }, (row) => ({ priority: row.priority }), { priority: 'high' }],
      ];
      for (const [what, links, other, read, wanted] of cases) {
        const [a, b] = offsets(round);
        const before = await deadlocks();
        const [one, two] = await burst(`two updates, one linking ${what}`, [call(ADMIN, 'tasks.update', { id: parent, recordIds: links }, a), call(OWNER, 'tasks.update', { id: parent, ...other }, b)]);
        broken[what] = (broken[what] ?? 0) + (await deadlocksSince(before));
        expect({ what, one: code(one as Outcome), two: code(two as Outcome) }).toEqual({ what, one: 'ok', two: 'ok' });
        const row = await taskRow(parent);
        if (!row) throw new Error('the Task is gone');
        expect({ what, links: row.recordIds, ...read(row) }).toEqual({ what, links: sorted(links), ...wanted });
      }
      expect(await projectMembers(privateProject)).toContain(sam());
    }
    tally.natural['deadlocks broken, two updates of one Task fired at once'] = JSON.stringify(broken);
    expect(broken).toEqual({ itself: 0, 'its private Project': 0, 'its subtask': 0 });
  }, LONG);

  it('driven: an update linking the Task to itself, parked, while another assigns someone outside its private Project: both ok, nothing lost, no deadlock broken', async () => {
    const privateProject = await project({ private: true });
    const parent = await task([], { projectId: privateProject });
    const met = await parked({ table: 'tasks', match: { id: parent } }, call(ADMIN, 'tasks.update', { id: parent, recordIds: [parent] }), call(OWNER, 'tasks.update', { id: parent, assigneeIds: [sam()] }));
    expect({ waited: met.waited, one: code(met.first), two: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, one: 'ok', two: 'ok', deadlocks: 0 });
    const row = await taskRow(parent);
    expect({ links: row?.recordIds, assignees: row?.assigneeIds, members: await projectMembers(privateProject) }).toEqual({ links: [parent], assignees: [sam()], members: [sam()] });
  }, LONG);

  it('regression: driven: an update assigning someone outside the private Project, parked holding the Task, while another links the Task to its Project: both ok, no deadlock broken', async () => {
    const privateProject = await project({ private: true });
    const parent = await task([], { projectId: privateProject });
    const met = await parked({ table: 'tasks', match: { id: parent } }, call(OWNER, 'tasks.update', { id: parent, assigneeIds: [sam()] }), call(ADMIN, 'tasks.update', { id: parent, recordIds: [privateProject] }));
    tally.natural['assignee update parked, then a link to its private Project'] = JSON.stringify({ deadlocks: met.deadlocks, one: code(met.first), two: code(met.second) });
    expect({ waited: met.waited, one: code(met.first), two: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, one: 'ok', two: 'ok', deadlocks: 0 });
  }, LONG);

  it('regression: driven: an update moving the Task to another Project, parked holding the Task, while another links the Task to its subtask: both ok, no deadlock broken', async () => {
    const from = await project();
    const to = await project();
    const parent = await task([], { projectId: from });
    const sub = await task([], { parentId: parent });
    const met = await parked({ table: 'tasks', match: { id: parent } }, call(OWNER, 'tasks.update', { id: parent, projectId: to }), call(ADMIN, 'tasks.update', { id: parent, recordIds: [sub] }));
    tally.natural['project move parked, then a link to its subtask'] = JSON.stringify({ deadlocks: met.deadlocks, one: code(met.first), two: code(met.second) });
    expect({ waited: met.waited, one: code(met.first), two: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, one: 'ok', two: 'ok', deadlocks: 0 });
    expect({ parent: (await taskRow(parent))?.projectId, links: (await taskRow(parent))?.recordIds, sub: (await taskRow(sub))?.projectId }).toEqual({ parent: to, links: [sub], sub: to });
  }, LONG);

  it('driven: a subtask added while an update moving the Task (and linking its subtask) waits for the Task: it moves too, no deadlock broken', async () => {
    const from = await project();
    const to = await project();
    const parent = await task([], { projectId: from });
    const sub = await task([], { parentId: parent });
    const broken = await deadlocks();
    const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-tasks-links' });
    admin.on('error', () => undefined);
    await admin.connect();
    let moving: Promise<Outcome>;
    let adding: Promise<Outcome>;
    let queued: boolean;
    try {
      await admin.query('BEGIN');
      await admin.query('SELECT id FROM records WHERE id = $1 FOR NO KEY UPDATE', [parent]);
      const base = await lockWaits();
      moving = as(OWNER).call('tasks.update', { id: parent, projectId: to, recordIds: [sub] });
      queued = await waitersReach(base + 1);
      adding = as(ADMIN).call('tasks.create', { title: job(), parentId: parent });
      await Promise.race([adding, pause(5000)]);
    } finally {
      await admin.query('COMMIT').catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
    const [moved, added] = [await moving, await adding];
    expect({ queued, moved: code(moved), added: code(added), deadlocks: await deadlocksSince(broken) }, `${said(moved)} / ${said(added)}`).toEqual({ queued: true, moved: 'ok', added: 'ok', deadlocks: 0 });
    const late = made(added) ?? '';
    expect({ parent: (await taskRow(parent))?.projectId, links: (await taskRow(parent))?.recordIds, sub: (await taskRow(sub))?.projectId, late: (await taskRow(late))?.projectId }).toEqual({ parent: to, links: [sub], sub: to, late: to });
  }, LONG);

  it('regression: driven: an update linking the Task to the private Project another update is moving it into, read before that move: both ok, no deadlock broken', async () => {
    const from = await project();
    const to = await project({ private: true });
    const parent = await task([], { projectId: from, assigneeIds: [sam()] });
    const met = await parked({ table: 'tasks', match: { id: parent } }, call(OWNER, 'tasks.update', { id: parent, projectId: to }), call(ADMIN, 'tasks.update', { id: parent, recordIds: [to] }));
    tally.natural['project move into a private Project parked, then a link to it'] = JSON.stringify({ deadlocks: met.deadlocks, one: code(met.first), two: code(met.second) });
    expect({ waited: met.waited, one: code(met.first), two: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, one: 'ok', two: 'ok', deadlocks: 0 });
    expect({ row: await taskRow(parent), members: await projectMembers(to) }).toEqual({ row: expect.objectContaining({ projectId: to, recordIds: [to] }) as unknown, members: [sam()] });
  }, LONG);
});

describe("a series' occurrences after its Contact was merged or moved to the trash", () => {
  let e: Harness;
  beforeAll(async () => {
    e = await bootRecords({ engine: true });
  }, 10 * 60_000);
  afterAll(async () => {
    await e?.close();
  });

  async function daily(recordIds: readonly string[]): Promise<{ id: string; nextAt: number }> {
    const startsOn = new Date(e.clock.now() + 2 * DAY).toISOString().slice(0, 10);
    const series = ok<{ id: string; nextAt: string | null }>(
      await rest(e, ADMIN).call('tasks.recurrences.create', { title: `Daily check-in with the tenant at ${flat()}`, recordIds, recurrence: { rule: 'FREQ=DAILY', timeZone: 'Europe/London', startsOn, startsAt: '09:00' } }),
      'a series',
    );
    if (series.nextAt === null) throw new Error('the series has no next time');
    return { id: series.id, nextAt: Date.parse(series.nextAt) };
  }

  async function occurrence(series: string, at: number): Promise<string[] | 'none'> {
    const ms = at + 60_000 - e.clock.now();
    if (ms > 0) await e.clock.advance(ms);
    const { rows } = await e.pools.admin.query<{ record_ids: string[] }>('SELECT record_ids FROM tasks WHERE series_id = $1 ORDER BY due_at LIMIT 1', [series]);
    const row = rows[0];
    return row ? sorted(row.record_ids) : 'none';
  }

  it('guard: a series linking a live Contact makes its occurrence linked to it', async () => {
    const who = await person(e);
    const series = await daily([who.id]);
    expect(await occurrence(series.id, series.nextAt)).toEqual([who.id]);
  }, LONG);

  it("regression: a series' occurrence after a merge of its Contact links the kept Contact, never the merged-away one", async () => {
    const keep = await person(e);
    const merged = await person(e);
    const series = await daily([merged.id]);
    ok(await rest(e, OWNER).call('contacts.merge.apply', { previewId: await contactMerge(keep, merged, e) }), 'merging the Contact');
    expect({ occurrence: await occurrence(series.id, series.nextAt), onMerged: await tasksLinking(merged.id, e) }).toEqual({ occurrence: [keep.id], onMerged: [] });
  }, LONG);

  it("regression: a series' occurrence after its Contact went to the trash links no Record in the trash", async () => {
    const who = await person(e);
    const series = await daily([who.id]);
    ok(await rest(e, OWNER).call('contacts.delete', { id: who.id }), 'moving the Contact to the trash');
    expect(await trashed(who.id, e)).toBe(true);
    expect(await occurrence(series.id, series.nextAt)).toEqual([]);
  }, LONG);
});
