// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { TenantContext } from '@mados/shared';
import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import type { Outcome } from '../src/index.ts';
import { ADMIN, OWNER, code, ok, rest, said } from './attack-calendars.ts';
import {
  as,
  burst,
  call,
  contactMerge,
  deadlocks,
  deadlocksSince,
  h,
  job,
  letting,
  LONG,
  made,
  offsets,
  parked,
  pause,
  person,
  type Person,
  queuedOn,
  ROUNDS,
  send,
  sorted,
  tally,
  task,
  taskRow,
  tasksLinking,
  trashed,
} from './attack-tasks-link-races.ts';

async function personWithLetting(order: 'below' | 'above'): Promise<{ who: Person; opportunityId: string }> {
  if (order === 'above') {
    const who = await person();
    return { who, opportunityId: await letting({ contactId: who.id }) };
  }
  const walkIn = await person();
  const opportunityId = await letting({ contactId: walkIn.id });
  const who = await person();
  ok(await rest(h, OWNER).call('opportunities.update', { id: opportunityId, contactId: who.id }), 'moving the letting to the Contact');
  return { who, opportunityId };
}

async function inStep<T>(fn: () => Promise<T>): Promise<T> {
  ok(await rest(h, OWNER).call('opportunities.settings.update', { allowDifferentOwners: false, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners in step');
  try {
    return await fn();
  } finally {
    ok(await rest(h, OWNER).call('opportunities.settings.update', { allowDifferentOwners: true, ownerFollowsContact: false, contactOwnerFollows: false }), 'owners back to the default');
  }
}
const SETTINGS = ['default owners', 'owners in step'] as const;
const under = <T>(settings: (typeof SETTINGS)[number], fn: () => Promise<T>) => (settings === 'owners in step' ? inStep(fn) : fn());

async function exists(id: string): Promise<boolean> {
  return ((await h.pools.admin.query('SELECT 1 FROM records WHERE id = $1', [id])).rowCount ?? 0) > 0;
}

async function purgeAcme(): Promise<Outcome> {
  const acme = h.world.subAccount('Acme');
  const platform: TenantContext = { accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id: 'due-events' }, permissionVersion: 1 };
  try {
    const ids = await h.db.withTenantClient(platform, async (c: pg.PoolClient) => (await c.query<{ ids: string[] }>('SELECT tenancy.purge_trash(now(), 1000)::text[] AS ids')).rows[0]?.ids ?? []);
    return { ok: true, data: { purged: ids }, operation: null };
  } catch (error) {
    return { ok: false, status: 500, error: { code: 'internal', message: (error as Error).message } as unknown as Extract<Outcome, { ok: false }>['error'] };
  }
}

async function longTrashed(days: number): Promise<Person> {
  const who = await person();
  ok(await rest(h, OWNER).call('contacts.delete', { id: who.id }), 'moving the Contact to the trash');
  await h.pools.admin.query(`UPDATE records SET deleted_at = now() - make_interval(days => $2) WHERE id = $1`, [who.id, days]);
  return who;
}

describe('a Task linked to a Contact as the Contact is merged into another', () => {
  it('fired at once: the merge applies; tasks.create and tasks.update are on the kept Contact or refused as not found; a Task linking the kept Contact is made; nothing stays on the merged Contact; no deadlock broken', async () => {
    const broken = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < 2 * ROUNDS; round++) {
      const keep = await person();
      const merged = await person();
      const existing = await task();
      const previewId = await contactMerge(keep, merged);
      const [a, b] = offsets(round);
      const [applied, created, updated, onKept] = await burst('merge against a Task linking the Contact', [
        call(OWNER, 'contacts.merge.apply', { previewId }, a),
        call(ADMIN, 'tasks.create', { title: job(), recordIds: [merged.id] }, b),
        call(ADMIN, 'tasks.update', { id: existing, recordIds: [merged.id] }, b),
        call(ADMIN, 'tasks.create', { title: job(), recordIds: [keep.id] }, b),
      ]);
      expect(code(applied as Outcome), said(applied as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(created as Outcome));
      expect(['ok', 'not_found']).toContain(code(updated as Outcome));
      expect(code(onKept as Outcome), said(onKept as Outcome)).toBe('ok');
      seen.push(`${code(created as Outcome)}/${code(updated as Outcome)}`);
      const newOne = made(created as Outcome);
      expect({
        round,
        created: newOne ? (await taskRow(newOne))?.recordIds : 'refused',
        updated: (await taskRow(existing))?.recordIds,
        onKept: (await taskRow(made(onKept as Outcome) ?? ''))?.recordIds,
        onMerged: await tasksLinking(merged.id),
      }).toEqual({
        round,
        created: newOne ? [keep.id] : 'refused',
        updated: code(updated as Outcome) === 'ok' ? [keep.id] : [],
        onKept: [keep.id],
        onMerged: [],
      });
    }
    tally.natural['merge against a Task linking the Contact'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven both ways: a merge waits for a Task write that holds the Contact and carries it over; a Task write that meets a merge under way waits, then finds the Contact gone (not_found)', async () => {
    {
      const keep = await person();
      const merged = await person();
      const previewId = await contactMerge(keep, merged);
      const title = job();
      const met = await parked({ table: 'tasks', match: { title } }, call(ADMIN, 'tasks.create', { title, recordIds: [merged.id] }), call(OWNER, 'contacts.merge.apply', { previewId }));
      expect({ waited: met.waited, created: code(met.first), merged: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, created: 'ok', merged: 'ok', deadlocks: 0 });
      expect({ links: (await taskRow(made(met.first) ?? ''))?.recordIds, onMerged: await tasksLinking(merged.id) }).toEqual({ links: [keep.id], onMerged: [] });
    }
    {
      const keep = await person();
      const merged = await person();
      const existing = await task();
      const previewId = await contactMerge(keep, merged);
      const met = await parked({ table: 'tasks', match: { id: existing } }, call(ADMIN, 'tasks.update', { id: existing, recordIds: [merged.id] }), call(OWNER, 'contacts.merge.apply', { previewId }));
      expect({ waited: met.waited, updated: code(met.first), merged: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, updated: 'ok', merged: 'ok', deadlocks: 0 });
      expect({ links: (await taskRow(existing))?.recordIds, onMerged: await tasksLinking(merged.id) }).toEqual({ links: [keep.id], onMerged: [] });
    }
    {
      const keep = await person();
      const merged = await person();
      const previewId = await contactMerge(keep, merged);
      const met = await parked({ table: 'records', match: { id: merged.id } }, call(OWNER, 'contacts.merge.apply', { previewId }), call(ADMIN, 'tasks.create', { title: job(), recordIds: [merged.id] }));
      expect({ waited: met.waited, merged: code(met.first), created: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, merged: 'ok', created: 'not_found', deadlocks: 0 });
      expect(await tasksLinking(merged.id)).toEqual([]);
    }
    {
      const keep = await person();
      const merged = await person();
      const existing = await task([merged.id]);
      const previewId = await contactMerge(keep, merged);
      const met = await parked(
        { table: 'records', match: { id: merged.id } },
        call(OWNER, 'contacts.merge.apply', { previewId }),
        call(ADMIN, 'tasks.update', { id: existing, recordIds: [merged.id], priority: 'urgent' }),
      );
      expect({ waited: met.waited, merged: code(met.first), updated: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, merged: 'ok', updated: 'not_found', deadlocks: 0 });
      const after = await taskRow(existing);
      expect({ links: after?.recordIds, priority: after?.priority, onMerged: await tasksLinking(merged.id) }).toEqual({ links: [keep.id], priority: 'normal', onMerged: [] });
    }
    {
      const keep = await person();
      const merged = await person();
      const previewId = await contactMerge(keep, merged);
      const met = await parked({ table: 'records', match: { id: merged.id } }, call(OWNER, 'contacts.merge.apply', { previewId }), call(ADMIN, 'tasks.create', { title: job(), recordIds: [keep.id] }));
      expect({ waited: met.waited, merged: code(met.first), created: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, merged: 'ok', created: 'ok', deadlocks: 0 });
      expect((await taskRow(made(met.second) ?? ''))?.recordIds).toEqual([keep.id]);
    }
  }, LONG);
});

describe('a Task linked to a Contact as the Contact is moved to the trash or purged', () => {
  it('fired at once: the trash move applies; tasks.create and tasks.update are refused as not found, or stand linked to the Contact as a Task linked just before a trash move does', async () => {
    const before = await person();
    const linked = await task([before.id]);
    ok(await rest(h, OWNER).call('contacts.delete', { id: before.id }), 'moving the Contact to the trash');
    expect(await taskRow(linked)).toMatchObject({ recordIds: [before.id], trashed: false });
    const broken = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < 2 * ROUNDS; round++) {
      const who = await person();
      const existing = await task();
      const [a, b] = offsets(round);
      const [gone, created, updated] = await burst('trash against a Task linking the Contact', [
        call(OWNER, 'contacts.delete', { id: who.id }, a),
        call(ADMIN, 'tasks.create', { title: job(), recordIds: [who.id] }, b),
        call(ADMIN, 'tasks.update', { id: existing, recordIds: [who.id] }, b),
      ]);
      expect(code(gone as Outcome)).toBe('ok');
      expect(['ok', 'not_found']).toContain(code(created as Outcome));
      expect(['ok', 'not_found']).toContain(code(updated as Outcome));
      seen.push(`${code(created as Outcome)}/${code(updated as Outcome)}`);
      const newOne = made(created as Outcome);
      const createdRow = newOne ? await taskRow(newOne) : null;
      expect({ round, inTheTrash: await trashed(who.id), created: createdRow ? { links: createdRow.recordIds, trashed: createdRow.trashed } : null, updated: (await taskRow(existing))?.recordIds }).toEqual({
        round,
        inTheTrash: true,
        created: newOne ? { links: [who.id], trashed: false } : null,
        updated: code(updated as Outcome) === 'ok' ? [who.id] : [],
      });
    }
    tally.natural['trash against a Task linking the Contact'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('driven both ways: a trash move waits for a Task write that holds the Contact; a Task write that meets a trash move under way waits, then finds the Contact gone (not_found)', async () => {
    {
      const who = await person();
      const title = job();
      const met = await parked({ table: 'tasks', match: { title } }, call(ADMIN, 'tasks.create', { title, recordIds: [who.id] }), call(OWNER, 'contacts.delete', { id: who.id }));
      expect({ waited: met.waited, created: code(met.first), trashed: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, created: 'ok', trashed: 'ok', deadlocks: 0 });
      expect(await taskRow(made(met.first) ?? '')).toMatchObject({ recordIds: [who.id], trashed: false });
    }
    {
      const who = await person();
      const met = await parked({ table: 'records', match: { id: who.id } }, call(OWNER, 'contacts.delete', { id: who.id }), call(ADMIN, 'tasks.create', { title: job(), recordIds: [who.id] }));
      expect({ waited: met.waited, trashed: code(met.first), created: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, trashed: 'ok', created: 'not_found', deadlocks: 0 });
      expect(await tasksLinking(who.id)).toEqual([]);
    }
    {
      const who = await person();
      const existing = await task();
      const met = await parked({ table: 'records', match: { id: who.id } }, call(OWNER, 'contacts.delete', { id: who.id }), call(ADMIN, 'tasks.update', { id: existing, recordIds: [who.id] }));
      expect({ waited: met.waited, trashed: code(met.first), updated: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ waited: true, trashed: 'ok', updated: 'not_found', deadlocks: 0 });
      expect(await tasksLinking(who.id)).toEqual([]);
    }
  }, LONG);

  it('fired at once with the trash purge: a Contact 40 days in the trash is purged, and tasks.create naming it is refused as not found, no Task left on its id', async () => {
    const broken = await deadlocks();
    const seen: string[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const who = await longTrashed(40);
      const [a, b] = offsets(round);
      const [purged, created] = await Promise.all([pause(a).then(purgeAcme), pause(b).then(() => as(ADMIN).call('tasks.create', { title: job(), recordIds: [who.id] }))]);
      tally.calls += 2;
      expect(code(purged), said(purged)).toBe('ok');
      expect(code(created), said(created)).toBe('not_found');
      seen.push(code(created));
      expect({ round, purged: !(await exists(who.id)), linking: await tasksLinking(who.id) }).toEqual({ round, purged: true, linking: [] });
    }
    tally.natural['purge against tasks.create'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
  }, LONG);

  it('regression: driven: a purge queued ahead of a Task naming two Contacts in the trash, purged in the reverse of their id order: both answered, no deadlock broken', async () => {
    const lower = await longTrashed(40);
    const higher = await longTrashed(41);
    expect(lower.id < higher.id).toBe(true);
    const met = await queuedOn(higher.id, purgeAcme, () => as(ADMIN).call('tasks.create', { title: job(), recordIds: [lower.id, higher.id] }));
    tally.natural['purge queued ahead of a Task naming two trashed Contacts'] = JSON.stringify({ deadlocks: met.deadlocks, purge: said(met.first).slice(0, 200), create: code(met.second) });
    expect({ queued: met.waited, purge: code(met.first), create: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, purge: 'ok', create: 'not_found', deadlocks: 0 });
  }, LONG);
});

describe('a Task linked to a Contact and an Opportunity as the Contact is merged into another', () => {
  async function leftRight(what: string, outcome: Outcome, taskId: string | null, keep: Person, merged: Person, opportunityId: string): Promise<void> {
    expect(['ok', 'not_found'], `${what}: ${said(outcome)}`).toContain(code(outcome));
    if (taskId !== null) expect({ what, links: (await taskRow(taskId))?.recordIds }).toEqual({ what, links: outcome.ok ? sorted([keep.id, opportunityId]) : [] });
    expect({ what, onMerged: await tasksLinking(merged.id), mergedInTheTrash: await trashed(merged.id), letting: await trashed(opportunityId) }).toEqual({ what, onMerged: [], mergedInTheTrash: true, letting: false });
  }

  it('fired at once, under default owners and owners in step, the Opportunity id below and above the Contact: tasks.create and tasks.update on the kept Contact and the Opportunity, or refused; no error, nothing on the merged Contact', async () => {
    const broken = await deadlocks();
    const seen: Record<string, string[]> = {};
    for (const settings of SETTINGS) {
      for (const order of ['below', 'above'] as const) {
        await under(settings, async () => {
          for (let round = 0; round < 2; round++) {
            const keep = await person();
            const { who: merged, opportunityId } = await personWithLetting(order);
            expect(order === 'below' ? opportunityId < merged.id : opportunityId > merged.id).toBe(true);
            const existing = await task();
            const previewId = await contactMerge(keep, merged);
            const [a, b] = offsets(round + (order === 'above' ? 1 : 0));
            const [applied, created, updated] = await burst(`merge against a Task on the Contact and its letting (${settings}, ${order})`, [
              call(OWNER, 'contacts.merge.apply', { previewId }, a),
              call(ADMIN, 'tasks.create', { title: job(), recordIds: [merged.id, opportunityId] }, b),
              call(ADMIN, 'tasks.update', { id: existing, recordIds: [opportunityId, merged.id] }, b),
            ]);
            expect(code(applied as Outcome), said(applied as Outcome)).toBe('ok');
            await leftRight(`create, ${settings}, ${order}, round ${round}`, created as Outcome, made(created as Outcome), keep, merged, opportunityId);
            await leftRight(`update, ${settings}, ${order}, round ${round}`, updated as Outcome, existing, keep, merged, opportunityId);
            (seen[`${settings}, ${order}`] ??= []).push(`${code(created as Outcome)}/${code(updated as Outcome)}`);
          }
        });
      }
    }
    tally.natural['merge against a Task on the Contact and its letting'] = JSON.stringify(seen);
    expect({ deadlocks: await deadlocksSince(broken) }).toEqual({ deadlocks: 0 });
  }, LONG);

  for (const settings of SETTINGS) {
    for (const order of ['below', 'above'] as const) {
      it(`driven (${settings}, the Opportunity's id ${order} the Contact's): a merge queued ahead of tasks.create, and tasks.update queued ahead of a merge: all answered, no deadlock broken`, async () => {
        await under(settings, async () => {
          {
            const keep = await person();
            const { who: merged, opportunityId } = await personWithLetting(order);
            const previewId = await contactMerge(keep, merged);
            const met = await queuedOn(opportunityId, send(call(OWNER, 'contacts.merge.apply', { previewId })), send(call(ADMIN, 'tasks.create', { title: job(), recordIds: [merged.id, opportunityId] })));
            tally.natural[`merge queued ahead of tasks.create, ${settings}, ${order}`] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), create: code(met.second) });
            expect({ queued: met.waited, merge: code(met.first), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', deadlocks: 0 });
            await leftRight('merge first', met.second, made(met.second), keep, merged, opportunityId);
          }
          {
            const keep = await person();
            const { who: merged, opportunityId } = await personWithLetting(order);
            const existing = await task();
            const previewId = await contactMerge(keep, merged);
            const met = await queuedOn(merged.id, send(call(ADMIN, 'tasks.update', { id: existing, recordIds: [opportunityId, merged.id] })), send(call(OWNER, 'contacts.merge.apply', { previewId })));
            tally.natural[`tasks.update queued ahead of a merge, ${settings}, ${order}`] = JSON.stringify({ deadlocks: met.deadlocks, update: code(met.first), merge: code(met.second) });
            expect({ queued: met.waited, update: code(met.first), merge: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, update: 'ok', merge: 'ok', deadlocks: 0 });
            await leftRight('update first', met.first, existing, keep, merged, opportunityId);
          }
        });
      }, LONG);
    }
  }

  it("regression: driven (owners in step): a merge queued ahead of a Task linking the merged Contact and the kept Contact's Opportunity, its id below: both answered, no deadlock broken", async () => {
    await inStep(async () => {
      const keep = await person();
      const kept = await letting({ contactId: keep.id });
      const merged = await person();
      expect(kept < merged.id).toBe(true);
      const previewId = await contactMerge(keep, merged);
      const met = await queuedOn(kept, send(call(OWNER, 'contacts.merge.apply', { previewId })), send(call(ADMIN, 'tasks.create', { title: job(), recordIds: [merged.id, kept] })));
      tally.natural["merge queued ahead of a Task on the merged Contact and the kept one's letting"] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), create: code(met.second) });
      expect({ queued: met.waited, merge: code(met.first), create: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', create: 'not_found', deadlocks: 0 });
    });
  }, LONG);

  it("regression: driven (owners in step): a merge queued ahead of a Task linking the kept Contact and the merged Contact's Opportunity, its id below: both answered, no deadlock broken", async () => {
    await inStep(async () => {
      const merged = await person();
      const theirs = await letting({ contactId: merged.id });
      const keep = await person();
      expect(theirs < keep.id).toBe(true);
      const previewId = await contactMerge(keep, merged);
      const met = await queuedOn(theirs, send(call(OWNER, 'contacts.merge.apply', { previewId })), send(call(ADMIN, 'tasks.create', { title: job(), recordIds: [keep.id, theirs] })));
      tally.natural["merge queued ahead of a Task on the kept Contact and the merged one's letting"] = JSON.stringify({ deadlocks: met.deadlocks, merge: code(met.first), create: code(met.second) });
      expect({ queued: met.waited, merge: code(met.first), create: code(met.second), deadlocks: met.deadlocks }, `${said(met.first)} / ${said(met.second)}`).toEqual({ queued: true, merge: 'ok', create: 'ok', deadlocks: 0 });
      expect((await taskRow(made(met.second) ?? ''))?.recordIds).toEqual(sorted([keep.id, theirs]));
    });
  }, LONG);
});
