// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { OWNER, entryOf, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const SLOW = 6 * 60_000;
const TAG = newId().slice(-5).toLowerCase();

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function calm(): Promise<void> {
  await h.engine?.settle();
  await pause(1_500);
  await h.engine?.settle();
}

let met = 0;
async function patient(first: string): Promise<string> {
  const email = `${first}.${TAG}${++met}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName: first, lastName: 'Lindqvist', email }), `adding ${first}`).id;
}

async function listener(name: string, kind: string): Promise<string> {
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`${kind} ${TAG}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind, options: {}, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `${name} ${TAG}-${key('w')}`, type: 'marketing', from }), `making '${name}'`);
  ok(await owner().call('workflows.publish', { id: made.id }), `publishing '${name}'`);
  return made.id;
}

async function runs(workflowId: string, recordId: string): Promise<{ body: unknown; noteId: unknown }[]> {
  const { rows } = await h.pools.admin.query<{ started: { input?: Record<string, unknown> } | null }>(
    'SELECT log->0 AS started FROM workflow_enrollments WHERE workflow_id = $1 AND record_id = $2 AND NOT test AND deleted_at IS NULL ORDER BY started_at, id',
    [workflowId, recordId],
  );
  return rows.map((r) => {
    const input = r.started?.input ?? {};
    const facts = (typeof input['facts'] === 'object' && input['facts'] !== null ? input['facts'] : input) as Record<string, unknown>;
    return { body: facts['body'] ?? null, noteId: facts['noteId'] ?? null };
  });
}

async function runsWhen(workflowId: string, recordIds: readonly string[], n: number, ms = 30_000): Promise<{ body: unknown; noteId: unknown }[][]> {
  const until = Date.now() + ms;
  const all = () => Promise.all(recordIds.map((id) => runs(workflowId, id)));
  let seen = await all();
  while (seen.some((r) => r.length < n) && Date.now() < until) {
    await h.engine?.settle();
    await pause(250);
    seen = await all();
  }
  await calm();
  return all();
}

async function matchedTries(workflowId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: number }>("SELECT count(*)::int AS n FROM outbox_events WHERE event_type = 'workflows.trigger.tried' AND data->>'workflowId' = $1 AND data->>'matched' = 'true'", [workflowId]);
  return rows[0]?.n ?? -1;
}

let added = '';
let changed = '';
beforeAll(async () => {
  added = await listener('Note added follow-up', 'note.added');
  changed = await listener('Note changed follow-up', 'note.changed');
}, 10 * 60_000);

describe('a note on two patients, edited, its edit undone, saved unchanged, trashed and restored', () => {
  const FIRST = 'Prefers morning appointments.';
  const EDITED = 'Prefers morning appointments; allergic to latex.';
  const seen: Record<string, unknown> = {};
  let ada = '';
  let bob = '';
  let noteId = '';
  beforeAll(async () => {
    ada = await patient('Ada');
    bob = await patient('Bob');
    const people = [ada, bob];
    noteId = ok<{ id: string }>(await owner().call('records.notes.create', { recordIds: people, body: FIRST }), 'adding the note on both').id;
    seen['made'] = { added: await runsWhen(added, people, 1), changed: await runsWhen(changed, people, 1, 5_000) };
    const told = [await matchedTries(changed)];
    ok(await owner().call('records.notes.update', { id: noteId, body: EDITED }), 'editing its text');
    seen['edited'] = await runsWhen(changed, people, 1);
    told.push(await matchedTries(changed));
    ok(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'records.notes.update', noteId) }), 'undoing the edit');
    seen['undone'] = await runsWhen(changed, people, 2);
    told.push(await matchedTries(changed));
    ok(await owner().call('records.notes.update', { id: noteId, body: FIRST }), 'saving it with the text it has');
    seen['unchanged'] = await runsWhen(changed, people, 3, 5_000);
    told.push(await matchedTries(changed));
    ok(await owner().call('records.notes.delete', { id: noteId }), 'moving it to the trash');
    seen['trashed'] = await runsWhen(changed, people, 3, 5_000);
    told.push(await matchedTries(changed));
    ok(await owner().call('activity-log.undo', { entryId: await entryOf(h, 'records.notes.delete', noteId) }), 'restoring it from the trash');
    seen['restored'] = await runsWhen(changed, people, 3, 5_000);
    told.push(await matchedTries(changed));
    seen['told'] = told.slice(1).map((n, i) => n - (told[i] ?? 0));
    const { rows } = await h.pools.admin.query<{ body: string; deleted_at: Date | null }>('SELECT body, deleted_at FROM record_notes WHERE id = $1', [noteId]).catch(() => ({ rows: [] as { body: string; deleted_at: Date | null }[] }));
    seen['note'] = rows[0] === undefined ? null : { body: rows[0].body, live: rows[0].deleted_at === null };
    seen['addedAfter'] = await runsWhen(added, people, 2, 1_000);
  }, SLOW);

  it("its making starts note.added once on each patient and note.changed on neither", () => {
    expect(seen['made']).toEqual({ added: [[{ body: FIRST, noteId }], [{ body: FIRST, noteId }]], changed: [[], []] });
  });
  it('an edit of its text starts note.changed once on each patient, handed the new body and the note id', () => {
    expect(seen['edited']).toEqual([[{ body: EDITED, noteId }], [{ body: EDITED, noteId }]]);
  });
  it('the edit undone starts note.changed once more on each patient, handed the body it went back to', () => {
    expect(seen['undone']).toEqual([
      [{ body: EDITED, noteId }, { body: FIRST, noteId }],
      [{ body: EDITED, noteId }, { body: FIRST, noteId }],
    ]);
  });
  it('a save with the text it already has starts nothing', () => {
    expect(seen['unchanged']).toEqual(seen['undone']);
  });
  it('moving it to the trash starts nothing, and neither does restoring it (the undo of its delete); it is back, live, with its text', () => {
    expect({ trashed: seen['trashed'], restored: seen['restored'], note: seen['note'] }).toEqual({ trashed: seen['undone'], restored: seen['undone'], note: { body: FIRST, live: true } });
  });
  it("each change is told to the workflow's trigger once (one matched try per event, for both patients): the edit once, its undo once, the unchanged save, the trash and the restore never", () => {
    expect(seen['told']).toEqual([1, 1, 0, 0, 0]);
  });
  it('note.added stays at one start on each patient through it all', () => {
    expect(seen['addedAfter']).toEqual([[{ body: FIRST, noteId }], [{ body: FIRST, noteId }]]);
  });
});
