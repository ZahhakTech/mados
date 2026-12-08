// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, code, contact, entryAbout, fresh, ok, opportunity, pipeline, rest, said, stage, task, undo, userId } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, bootRecords, drain, job } from './attack-records.ts';
import { company, customObject, domain, liveWithDomain, objectRecord, objectRights, withAutoLink, type ObjectOut } from './attack-companies.ts';
import { allDay, book, calendar, freshDay, instant } from './attack-calendars.ts';
import type { RoleAction } from '@mados/tools';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 240_000);
afterAll(async () => {
  await h.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const samsAssistant = () => h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp');

const CONTACTS: Record<string, readonly RoleAction[]> = { contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS };
const withModule = (module: string, actions: readonly RoleAction[]) => ({ ...CONTACTS, [module]: actions });

const TABLES: Record<string, string> = { opportunity: 'opportunities', task: 'tasks', company: 'companies', booking: 'bookings' };

async function stored(id: string): Promise<string> {
  const { rows } = await h.pools.admin.query<{ kind: string; version: string; deleted: boolean; owner_id: string | null; fields: unknown }>(
    `SELECT r.kind, r.version::text AS version, r.deleted_at IS NOT NULL AS deleted, s.owner_id, s.fields
     FROM records r LEFT JOIN record_state s ON s.sub_account_id = r.sub_account_id AND s.account_id = r.account_id AND s.record_id = r.id WHERE r.id = $1`,
    [id],
  );
  const record = rows[0];
  if (!record) throw new Error(`no Record ${id}`);
  const table = TABLES[record.kind];
  const own = table ? (await h.pools.admin.query<{ row: unknown }>(`SELECT to_jsonb(t) - 'updated_at' AS row FROM ${table} t WHERE t.id = $1`, [id])).rows[0]?.row : null;
  return JSON.stringify({ ...record, own });
}

async function inTrash(id: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ yes: boolean }>('SELECT deleted_at IS NOT NULL AS yes FROM records WHERE id = $1', [id]);
  return rows[0]?.yes === true;
}

const storedAll = async (ids: readonly string[]) => Promise.all(ids.map((id) => stored(id)));

async function undoAsSam(entryId: string, ids: readonly string[], rights: Record<string, readonly RoleAction[]>, d: () => Driver = sam): Promise<{ refused: boolean; changed: boolean; said: string; outcome: Outcome }> {
  const before = await storedAll(ids);
  const outcome = await asRole(h, 'Sam', { rights }, () => undo(d(), entryId));
  const after = await storedAll(ids);
  return { refused: ['forbidden', 'not_found'].includes(code(outcome)), changed: JSON.stringify(before) !== JSON.stringify(after), said: said(outcome), outcome };
}

async function assistantUndo(entryId: string, ids: readonly string[], rights: Record<string, readonly RoleAction[]>): Promise<{ asked: boolean; refused: boolean; changed: boolean; said: string; outcome: Outcome }> {
  const before = await storedAll(ids);
  const { asked, outcome } = await asRole(h, 'Sam', { rights }, async () => {
    const assistant = samsAssistant();
    const first = await undo(assistant, entryId);
    const approvalId = first.ok || first.error.code !== 'approval_required' ? undefined : first.error.approval?.id;
    if (approvalId === undefined) return { asked: false, outcome: first };
    const bySam = await sam().call('approvals.decide', { id: approvalId, decision: 'approve' });
    if (!bySam.ok) ok(await owner().call('approvals.decide', { id: approvalId, decision: 'approve' }), "the Owner approving the assistant's undo");
    return { asked: true, outcome: await assistant.call('activity-log.undo', { entryId }, { approvalId }) };
  });
  const after = await storedAll(ids);
  return { asked, refused: ['forbidden', 'not_found'].includes(code(outcome)), changed: JSON.stringify(before) !== JSON.stringify(after), said: said(outcome), outcome };
}

async function bulk(d: Driver, kind: string, ids: readonly string[], action: Record<string, unknown>): Promise<string> {
  const started = ok<{ id: string }>(await d.call('records.bulk.start', { kind, selection: { ids }, action }), `starting a bulk ${JSON.stringify(action)} on ${kind}`);
  await drain(h);
  const j = await job(d, started.id);
  if (j.done !== ids.length) throw new Error(`the bulk job did ${j.done} of ${ids.length}: ${JSON.stringify(j.results)}`);
  const first = ids[0];
  if (!first) throw new Error('no ids');
  return entryAbout(h, 'records.bulk.start', first);
}

const conflictsOf = (outcome: Outcome) => (outcome.ok ? ((outcome.data as { conflicts?: unknown[] }).conflicts ?? []) : null);

async function opportunityBulk(field: 'stageId' | 'status' | 'value'): Promise<{ entry: string; ids: string[]; startStage: string }> {
  const p = await pipeline(h);
  const ids = [(await opportunity(h, p, { value: { amountMicros: 1_000_000 } })).id, (await opportunity(h, p, { value: { amountMicros: 2_000_000 } })).id];
  const value = field === 'stageId' ? stage(p, 'Proposal') : field === 'status' ? { status: 'won' } : { amountMicros: 9_000_000 };
  return { entry: await bulk(owner(), 'opportunity', ids, { type: 'update', field, value }), ids, startStage: stage(p, 'New') };
}

async function opportunityRows(ids: readonly string[]) {
  const { rows } = await h.pools.admin.query<{ id: string; stage_id: string; status: string; amount_micros: string }>(
    'SELECT id, stage_id, status, amount_micros::text AS amount_micros FROM opportunities WHERE id = ANY ($1::uuid[]) ORDER BY id',
    [[...ids]],
  );
  return rows;
}

describe('Opportunities moved, closed or valued through records.bulk.start (its right: Contacts edit)', () => {
  it('regression: with Opportunities view only, undoing a bulk stage move is refused and the Opportunities stay in the new stage', async () => {
    const { entry, ids } = await opportunityBulk('stageId');
    const r = await undoAsSam(entry, ids, withModule('opportunities', ['view']));
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('regression: with no right in Opportunities, undoing a bulk win is refused and they stay won', async () => {
    const { entry, ids } = await opportunityBulk('status');
    const r = await undoAsSam(entry, ids, CONTACTS);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('regression: with Opportunities view only, undoing a bulk value change is refused and the value stays', async () => {
    const { entry, ids } = await opportunityBulk('value');
    const r = await undoAsSam(entry, ids, withModule('opportunities', ['view']));
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it("regression: over MCP, Sam's assistant with Opportunities view only, approved by a person, is still refused undoing a bulk stage move", async () => {
    const { entry, ids } = await opportunityBulk('stageId');
    const r = await assistantUndo(entry, ids, withModule('opportunities', ['view']));
    expect({ asked: r.asked, refused: r.refused, changed: r.changed }, r.said).toEqual({ asked: true, refused: true, changed: false });
  });

  it("control: over MCP, Sam's assistant with edit in Opportunities, approved by a person, undoes the bulk stage move", async () => {
    const { entry, ids, startStage } = await opportunityBulk('stageId');
    const r = await assistantUndo(entry, ids, withModule('opportunities', STAFF_ACTIONS));
    const rows = await opportunityRows(ids);
    expect({ asked: r.asked, ok: r.outcome.ok, back: rows.every((row) => row.stage_id === startStage) }, r.said).toEqual({ asked: true, ok: true, back: true });
  });

  it('control: with edit in Opportunities as well, Sam undoes the bulk stage move, win and value change', async () => {
    const results: Record<string, unknown> = {};
    for (const field of ['stageId', 'status', 'value'] as const) {
      const { entry, ids, startStage } = await opportunityBulk(field);
      const r = await undoAsSam(entry, ids, withModule('opportunities', STAFF_ACTIONS));
      const rows = await opportunityRows(ids);
      results[field] = { ok: r.outcome.ok, conflicts: conflictsOf(r.outcome), back: rows.map((row) => `${row.stage_id === startStage}:${row.status}:${row.amount_micros}`).sort() };
    }
    expect(results).toEqual({
      stageId: { ok: true, conflicts: [], back: ['true:open:1000000', 'true:open:2000000'] },
      status: { ok: true, conflicts: [], back: ['true:open:1000000', 'true:open:2000000'] },
      value: { ok: true, conflicts: [], back: ['true:open:1000000', 'true:open:2000000'] },
    });
  });
});

async function taskBulk(field: 'priority' | 'dueAt'): Promise<{ entry: string; ids: string[] }> {
  const ids = [(await task(h)).id, (await task(h)).id];
  const value = field === 'priority' ? 'urgent' : '2027-03-01T10:00:00Z';
  return { entry: await bulk(owner(), 'task', ids, { type: 'update', field, value }), ids };
}

async function taskRows(ids: readonly string[]) {
  const { rows } = await h.pools.admin.query<{ priority: string; due_at: Date | null }>('SELECT priority, due_at FROM tasks WHERE id = ANY ($1::uuid[]) ORDER BY id', [[...ids]]);
  return rows.map((row) => `${row.priority}:${row.due_at === null ? 'none' : 'due'}`);
}

describe('Tasks given a priority or due time through records.bulk.start (its right: Contacts edit)', () => {
  it('regression: with Tasks view only, undoing a bulk priority change on Tasks is refused and the priority stays', async () => {
    const { entry, ids } = await taskBulk('priority');
    const r = await undoAsSam(entry, ids, withModule('tasks', ['view']));
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('regression: with no right in Tasks, undoing a bulk due-time change on Tasks is refused and the due time stays', async () => {
    const { entry, ids } = await taskBulk('dueAt');
    const r = await undoAsSam(entry, ids, CONTACTS);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('control: with edit in Tasks as well, Sam undoes the bulk priority and due-time changes', async () => {
    const out: Record<string, unknown> = {};
    for (const field of ['priority', 'dueAt'] as const) {
      const { entry, ids } = await taskBulk(field);
      const r = await undoAsSam(entry, ids, withModule('tasks', STAFF_ACTIONS));
      out[field] = { ok: r.outcome.ok, conflicts: conflictsOf(r.outcome), back: await taskRows(ids) };
    }
    expect(out).toEqual({
      priority: { ok: true, conflicts: [], back: ['normal:none', 'normal:none'] },
      dueAt: { ok: true, conflicts: [], back: ['normal:none', 'normal:none'] },
    });
  });
});

async function companyFieldBulk(): Promise<{ entry: string; ids: string[] }> {
  const f = ok<{ key: string }>(await owner().call('custom-fields.create', { kind: 'company', name: fresh('Sector').replace(/\W/g, ' '), type: 'text' }), 'a Company field');
  const ids = [(await company(h)).id, (await company(h)).id];
  return { entry: await bulk(owner(), 'company', ids, { type: 'update', field: f.key, value: 'Shipping' }), ids };
}

async function companyMadeByContact(): Promise<{ entry: string; companyId: string; contactId: string }> {
  const d = domain('auto');
  const made = await withAutoLink(h, async () => contact(h, { email: `ada@${d}` }));
  const [companyId] = await liveWithDomain(h, d);
  if (!companyId) throw new Error(`no Company was made for ${d}`);
  return { entry: await entryAbout(h, 'contacts.create', companyId), companyId, contactId: made.id };
}

describe('Companies changed by tools of Contacts\' right', () => {
  it('regression: with Companies view only, undoing a bulk custom-field change on Companies is refused and the values stay', async () => {
    const { entry, ids } = await companyFieldBulk();
    const r = await undoAsSam(entry, ids, withModule('companies', ['view']));
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('control: with edit in Companies as well, Sam undoes the bulk custom-field change', async () => {
    const { entry, ids } = await companyFieldBulk();
    const before = await storedAll(ids);
    const r = await undoAsSam(entry, ids, withModule('companies', STAFF_ACTIONS));
    expect({ ok: r.outcome.ok, conflicts: conflictsOf(r.outcome), changed: JSON.stringify(await storedAll(ids)) !== JSON.stringify(before) }, r.said).toEqual({ ok: true, conflicts: [], changed: true });
  });

  it("regression: with Companies view only, undoing the Owner's contacts.create that made a Company is refused and the Company stays live", async () => {
    const { entry, companyId, contactId } = await companyMadeByContact();
    const r = await undoAsSam(entry, [companyId, contactId], withModule('companies', ['view']));
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('control: with every staff right in Companies as well, Sam undoes that contacts.create, and the Contact and its Company go to the trash', async () => {
    const { entry, companyId, contactId } = await companyMadeByContact();
    const r = await undoAsSam(entry, [companyId, contactId], withModule('companies', STAFF_ACTIONS));
    const trashed = await h.pools.admin.query<{ id: string }>('SELECT id FROM records WHERE id = ANY ($1::uuid[]) AND deleted_at IS NOT NULL', [[companyId, contactId]]);
    expect({ ok: r.outcome.ok, trashed: trashed.rows.length }, r.said).toEqual({ ok: true, trashed: 2 });
  });
});

async function objectBulk(): Promise<{ o: ObjectOut; entry: string; ids: string[] }> {
  const o = await customObject(h);
  const ids = [(await objectRecord(h, o)).id, (await objectRecord(h, o)).id];
  return { o, entry: await bulk(owner(), o.kind, ids, { type: 'update', field: o.nameFieldKey, value: fresh('Renamed') }), ids };
}

describe('a custom object\'s Records changed through records.bulk.start (its right: Contacts edit)', () => {
  it("regression: with view only in the object's rights module, undoing a bulk rename of its Records is refused and the names stay", async () => {
    const { o, entry, ids } = await objectBulk();
    const r = await undoAsSam(entry, ids, objectRights(o, ['view']));
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it("control: with edit in the object's rights module, Sam undoes the bulk rename", async () => {
    const { o, entry, ids } = await objectBulk();
    const before = await storedAll(ids);
    const r = await undoAsSam(entry, ids, objectRights(o));
    expect({ ok: r.outcome.ok, conflicts: conflictsOf(r.outcome), changed: JSON.stringify(await storedAll(ids)) !== JSON.stringify(before) }, r.said).toEqual({ ok: true, conflicts: [], changed: true });
  });
});

async function ownerMerged(attach: (mergedId: string) => Promise<string>): Promise<{ entry: string; attached: string; mergedId: string }> {
  const keep = await contact(h);
  const other = await contact(h);
  const attached = await attach(other.id);
  const p = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: keep.id, mergeId: other.id }), 'previewing the merge');
  ok(await owner().call('contacts.merge.apply', { previewId: p.id }), 'applying the merge');
  return { entry: await entryAbout(h, 'contacts.merge.apply', other.id), attached, mergedId: other.id };
}

describe("other kinds' Records a Contact merge moved (contacts.merge.apply, its right: Contacts delete)", () => {
  it("regression: with no right in Tasks, undoing the Owner's merge that moved a Task's link is refused and the Task stays on the kept Contact", async () => {
    const { entry, attached, mergedId } = await ownerMerged(async (id) => (await task(h, { recordIds: [id] })).id);
    const r = await undoAsSam(entry, [attached, mergedId], CONTACTS);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it("regression: with no right in Calendars, undoing the Owner's merge that moved a booking is refused and the booking stays on the kept Contact", async () => {
    const { entry, attached, mergedId } = await ownerMerged(bookingFor);
    const r = await undoAsSam(entry, [attached, mergedId], CONTACTS);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it("regression: with no right in Opportunities, undoing the Owner's merge that moved an Opportunity is refused and the Opportunity stays on the kept Contact", async () => {
    const p = await pipeline(h);
    const { entry, attached, mergedId } = await ownerMerged(async (id) => (await opportunity(h, p, { contactId: id })).id);
    const r = await undoAsSam(entry, [attached, mergedId], CONTACTS);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it("control: with edit in Tasks and Calendars as well, Sam undoes the Owner's merges, and the Task and the booking are the merged Contact's again", async () => {
    const t = await ownerMerged(async (id) => (await task(h, { recordIds: [id] })).id);
    const b = await ownerMerged(bookingFor);
    const rights = { ...CONTACTS, tasks: STAFF_ACTIONS, calendars: STAFF_ACTIONS };
    const rt = await undoAsSam(t.entry, [t.attached], rights);
    const rb = await undoAsSam(b.entry, [b.attached], rights);
    expect({ task: [rt.outcome.ok, await pointsAt(t.attached, t.mergedId)], booking: [rb.outcome.ok, await pointsAt(b.attached, b.mergedId)] }, `${rt.said} ${rb.said}`).toEqual({
      task: [true, true],
      booking: [true, true],
    });
  });
});

async function mergeAndUndo(rights: Record<string, readonly RoleAction[]>, attach: (mergedId: string) => Promise<string>): Promise<{ merged: Outcome; undone: Outcome | null; back: boolean }> {
  const keep = await contact(h);
  const other = await contact(h);
  const attached = await attach(other.id);
  return asRole(h, 'Sam', { rights }, async () => {
    const p = await sam().call('contacts.merge.preview', { keepId: keep.id, mergeId: other.id });
    if (!p.ok) return { merged: p, undone: null, back: false };
    const merged = await sam().call('contacts.merge.apply', { previewId: (p.data as { id: string }).id });
    if (!merged.ok) return { merged, undone: null, back: false };
    const undone = await undo(sam(), await entryAbout(h, 'contacts.merge.apply', other.id));
    return { merged, undone, back: await pointsAt(attached, other.id) };
  });
}

async function pointsAt(id: string, contactId: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ yes: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM tasks WHERE id = $1 AND $2::uuid = ANY (record_ids))
         OR EXISTS (SELECT 1 FROM opportunities WHERE id = $1 AND contact_id = $2)
         OR EXISTS (SELECT 1 FROM bookings WHERE id = $1 AND contact_id = $2) AS yes`,
    [id, contactId],
  );
  return rows[0]?.yes === true;
}

const mergeSummary = (r: { merged: Outcome; undone: Outcome | null; back: boolean }) => ({ merged: code(r.merged), undone: r.undone === null ? null : code(r.undone), back: r.back });

async function bookingFor(contactId: string): Promise<string> {
  const d = rest(h, OWNER, 'Acme');
  ok(await d.call('calendars.schedules.set', { userId: userId(h, OWNER), hours: allDay('UTC') }), "setting the Owner's hours");
  const cal = await calendar(h, { timeZone: 'UTC', hours: allDay('UTC'), assignment: { mode: 'one', userIds: [userId(h, OWNER)], bookerPicks: false } }, d);
  return (await book(d, { calendarId: cal.id, contactId, start: instant(freshDay(), '10:00', 'UTC') })).id;
}

describe('undos a Role with only the original tool\'s right may still take', () => {
  it('Sam with Contacts rights alone merges a Contact that a Task names, then undoes the merge, and the Task names it again', async () => {
    const r = await mergeAndUndo(CONTACTS, async (id) => (await task(h, { recordIds: [id] })).id);
    expect(mergeSummary(r), r.undone ? said(r.undone) : said(r.merged)).toEqual({ merged: 'ok', undone: 'ok', back: true });
  });

  it('Sam with Contacts rights alone merges a Contact that has a booking, then undoes the merge, and the booking is its own again', async () => {
    const r = await mergeAndUndo(CONTACTS, bookingFor);
    expect(mergeSummary(r), r.undone ? said(r.undone) : said(r.merged)).toEqual({ merged: 'ok', undone: 'ok', back: true });
  });

  it('regression: Sam with Contacts rights alone merges a Contact that has an Opportunity, then undoes the merge, and the Opportunity is its own again', async () => {
    const p = await pipeline(h);
    const r = await mergeAndUndo(CONTACTS, async (id) => (await opportunity(h, p, { contactId: id })).id);
    expect(mergeSummary(r), r.undone ? said(r.undone) : said(r.merged)).toEqual({ merged: 'ok', undone: 'ok', back: true });
  });

  it('Sam with view and create in Tasks adds a Task and undoes it', async () => {
    const out = await asRole(h, 'Sam', { rights: withModule('tasks', ['view', 'create']) }, async () => {
      const t = await task(h, {}, sam());
      return { undone: code(await undo(sam(), await entryAbout(h, 'tasks.create', t.id))), trashed: await inTrash(t.id) };
    });
    expect(out).toEqual({ undone: 'ok', trashed: true });
  });

  it('Sam with view and create in Companies adds a Company and undoes it', async () => {
    const out = await asRole(h, 'Sam', { rights: withModule('companies', ['view', 'create']) }, async () => {
      const c = await company(h, {}, sam());
      return { undone: code(await undo(sam(), await entryAbout(h, 'companies.create', c.id))), trashed: await inTrash(c.id) };
    });
    expect(out).toEqual({ undone: 'ok', trashed: true });
  });

  it('regression: Sam with view and create in Opportunities adds an Opportunity and undoes it', async () => {
    const p = await pipeline(h);
    const out = await asRole(h, 'Sam', { rights: withModule('opportunities', ['view', 'create']) }, async () => {
      const o = await opportunity(h, p, {}, sam());
      const undone = await undo(sam(), await entryAbout(h, 'opportunities.create', o.id));
      return { undone: code(undone), said: said(undone), trashed: await inTrash(o.id) };
    });
    expect({ undone: out.undone, trashed: out.trashed }, out.said).toEqual({ undone: 'ok', trashed: true });
  });

  it('Sam with view and create in Companies adds a Contact that auto-link gives a new Company, and undoes it: both go', async () => {
    const d = domain('own');
    const out = await withAutoLink(h, () =>
      asRole(h, 'Sam', { rights: withModule('companies', ['view', 'create']) }, async () => {
        const c = await contact(h, { email: `cy@${d}` }, sam());
        const [companyId] = await liveWithDomain(h, d);
        if (!companyId) return { made: false, undone: 'none', said: '', trashed: 0 };
        const undone = await undo(sam(), await entryAbout(h, 'contacts.create', c.id));
        const trashed = await h.pools.admin.query<{ id: string }>('SELECT id FROM records WHERE id = ANY ($1::uuid[]) AND deleted_at IS NOT NULL', [[companyId, c.id]]);
        return { made: true, undone: code(undone), said: said(undone), trashed: trashed.rows.length };
      }),
    );
    expect({ made: out.made, undone: out.undone, trashed: out.trashed }, out.said).toEqual({ made: true, undone: 'ok', trashed: 2 });
  });

  it('regression: Sam with Contacts rights alone deletes a Contact that has an Opportunity, then undoes it, and both are live again', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const o = await opportunity(h, p, { contactId: c.id });
    const out = await asRole(h, 'Sam', { rights: CONTACTS }, async () => {
      const deleted = await sam().call('contacts.delete', { id: c.id });
      if (!deleted.ok) return { deleted: code(deleted), undone: 'none', said: said(deleted), trashed: [false, false] };
      const undone = await undo(sam(), await entryAbout(h, 'contacts.delete', c.id));
      return { deleted: 'ok', undone: code(undone), said: said(undone), trashed: [await inTrash(c.id), await inTrash(o.id)] };
    });
    expect({ deleted: out.deleted, undone: out.undone, trashed: out.trashed }, out.said).toEqual({ deleted: 'ok', undone: 'ok', trashed: [false, false] });
  });

  it('Sam with Contacts rights alone deletes a Contact that a Task names, then undoes it, and the Contact is live again', async () => {
    const c = await contact(h);
    const t = await task(h, { recordIds: [c.id] });
    const out = await asRole(h, 'Sam', { rights: CONTACTS }, async () => {
      const deleted = await sam().call('contacts.delete', { id: c.id });
      if (!deleted.ok) return { deleted: code(deleted), undone: 'none', said: said(deleted), trashed: [false, false] };
      const undone = await undo(sam(), await entryAbout(h, 'contacts.delete', c.id));
      return { deleted: 'ok', undone: code(undone), said: said(undone), trashed: [await inTrash(c.id), await inTrash(t.id)] };
    });
    expect({ deleted: out.deleted, undone: out.undone, trashed: out.trashed }, out.said).toEqual({ deleted: 'ok', undone: 'ok', trashed: [false, false] });
  });

  it("regression: Sam with Contacts rights alone is refused undoing the Owner's delete of a Contact that took its Opportunity to the trash", async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const o = await opportunity(h, p, { contactId: c.id });
    ok(await owner().call('contacts.delete', { id: c.id }), "the Owner deleting the Contact");
    const r = await undoAsSam(await entryAbout(h, 'contacts.delete', c.id), [c.id, o.id], CONTACTS);
    expect({ refused: r.refused, changed: r.changed, trashed: [await inTrash(c.id), await inTrash(o.id)] }, r.said).toEqual({ refused: true, changed: false, trashed: [true, true] });
  });

  it("control: with edit in Opportunities as well, Sam undoes the Owner's delete, and the Contact and its Opportunity are live again", async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const o = await opportunity(h, p, { contactId: c.id });
    ok(await owner().call('contacts.delete', { id: c.id }), "the Owner deleting the Contact");
    const r = await undoAsSam(await entryAbout(h, 'contacts.delete', c.id), [c.id, o.id], withModule('opportunities', STAFF_ACTIONS));
    expect({ ok: r.outcome.ok, trashed: [await inTrash(c.id), await inTrash(o.id)] }, r.said).toEqual({ ok: true, trashed: [false, false] });
  });
});

const OPP_EDIT = withModule('opportunities', STAFF_ACTIONS);
const OPP_VIEW = withModule('opportunities', ['view']);

async function samsOwnBulkMove(): Promise<{ entry: string; ids: string[]; startStage: string }> {
  const p = await pipeline(h);
  const ids = [(await opportunity(h, p)).id, (await opportunity(h, p)).id];
  const entry = await asRole(h, 'Sam', { rights: OPP_EDIT }, () => bulk(sam(), 'opportunity', ids, { type: 'update', field: 'stageId', value: stage(p, 'Proposal') }));
  return { entry, ids, startStage: stage(p, 'New') };
}

async function samsOwnUpdate(): Promise<{ entry: string; id: string }> {
  const p = await pipeline(h);
  const { id } = await opportunity(h, p);
  await asRole(h, 'Sam', { rights: OPP_EDIT }, async () => ok(await sam().call('opportunities.update', { id, name: fresh('Renamed') }), 'Sam renaming the Opportunity'));
  return { entry: await entryAbout(h, 'opportunities.update', id), id };
}

async function assistantTagged(after: readonly string[]): Promise<{ entry: string; id: string; assistant: Driver }> {
  const p = await pipeline(h);
  const { id } = await opportunity(h, p);
  const session = h.assistant('Sam', { subAccount: 'Acme', tools: ['records.tags.add', 'activity-log.undo', 'opportunities.get'] });
  const assistant = session.driver('mcp');
  await asRole(h, 'Sam', { rights: OPP_EDIT }, async () => ok(await assistant.call('records.tags.add', { recordId: id, tags: [fresh('flagged').replace(/\W/g, '-')] }), "the assistant tagging the Opportunity"));
  h.grants.update(session.grant.id, { tools: after });
  return { entry: await entryAbout(h, 'records.tags.add', id), id, assistant };
}

describe("the caller's own change, judged on the rights the caller has now", () => {
  it('regression: Sam bulk-moves Opportunities with edit in Opportunities, loses it, and undoing his own job is refused; they stay moved', async () => {
    const { entry, ids } = await samsOwnBulkMove();
    const r = await undoAsSam(entry, ids, OPP_VIEW);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('regression: Sam renames an Opportunity with edit in Opportunities, loses it, and undoing his own change is refused; the name stays', async () => {
    const { entry, id } = await samsOwnUpdate();
    const r = await undoAsSam(entry, [id], OPP_VIEW);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('control: keeping edit in Opportunities, Sam undoes his own bulk move and his own rename', async () => {
    const moved = await samsOwnBulkMove();
    const rm = await undoAsSam(moved.entry, moved.ids, OPP_EDIT);
    const renamed = await samsOwnUpdate();
    const ru = await undoAsSam(renamed.entry, [renamed.id], OPP_EDIT);
    const back = (await opportunityRows(moved.ids)).every((row) => row.stage_id === moved.startStage);
    expect({ bulk: [rm.outcome.ok, back], update: [ru.outcome.ok, ru.changed] }, `${rm.said} ${ru.said}`).toEqual({ bulk: [true, true], update: [true, true] });
  });

  it("regression: an assistant whose Grant no longer lists records.tags.add is refused undoing its own tagging, and the tag stays", async () => {
    const { entry, id, assistant } = await assistantTagged(['activity-log.undo', 'opportunities.get', 'opportunities.update']);
    const r = await undoAsSam(entry, [id], OPP_EDIT, () => assistant);
    expect({ refused: r.refused, changed: r.changed }, r.said).toEqual({ refused: true, changed: false });
  });

  it('control: an assistant whose Grant still lists records.tags.add undoes its own tagging', async () => {
    const { entry, id, assistant } = await assistantTagged(['records.tags.add', 'activity-log.undo', 'opportunities.get']);
    const r = await undoAsSam(entry, [id], OPP_EDIT, () => assistant);
    expect({ ok: r.outcome.ok, changed: r.changed }, r.said).toEqual({ ok: true, changed: true });
  });
});
