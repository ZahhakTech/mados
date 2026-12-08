// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness } from '../src/index.ts';
import { email, type OpportunityOut, type PipelineOut } from './attack-opportunities.ts';
import { asRole, bootRecords, code, drain, dueNow, job, ok, OWNER, rest, STAFF_ACTIONS, type RoleSpec } from './attack-records.ts';
import {
  ALL_SYNC,
  CONTACT_OWNER_FOLLOWS,
  DEFAULTS,
  IN_STEP,
  OWNER_FOLLOWS,
  cast,
  csv,
  deal,
  emailOf,
  entryOfCall,
  eventMark,
  family,
  followedSince,
  held,
  importRows,
  linesOf,
  opening,
  people,
  person,
  pipeline,
  raisedSince,
  setOwners,
  summariesSince,
  type Family,
  type Owners,
} from './attack-owner-follow.ts';

let h: Harness;
let p: PipelineOut;
let q: PipelineOut;
beforeAll(async () => {
  h = await bootRecords();
  p = await pipeline(h, ['New', 'Quoted', 'Signed']);
  q = await pipeline(h, ['Lead', 'Site visit', 'Signed']);
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
afterEach(async () => {
  await setOwners(h, DEFAULTS);
});

const owner = () => rest(h);
const cli = (who = OWNER) => h.as(who, { subAccount: 'Acme' }).driver('cli');
const mcp = (who = OWNER) => h.assistant(who, { subAccount: 'Acme' }).driver('mcp');

const OPPORTUNITIES_ONLY: RoleSpec = { rights: { contacts: ['view'], opportunities: STAFF_ACTIONS } };
const BOTH: RoleSpec = { rights: { contacts: STAFF_ACTIONS, opportunities: STAFF_ACTIONS } };
const VIEW_ONLY: RoleSpec = { rights: { contacts: ['view'], opportunities: ['view'] } };

const ofFamily = (f: Family) => people(h, { c: f.c, o: f.o, w: f.w });

interface UndoOut {
  entryId: string;
  undoOf: string;
  conflicts: { recordId: string; reason: string }[];
}

async function emailOfContact(id: string): Promise<string> {
  const c = ok<{ email: string | null }>(await owner().call('contacts.get', { id }), 'reading the Contact');
  if (!c.email) throw new Error('the Contact has no email');
  return c.email;
}

async function batchEntries(jobId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ activity_id: string }>("SELECT activity_id FROM outbox_events WHERE event_type = 'records.bulk.batch' AND data->>'jobId' = $1 ORDER BY seq", [jobId]);
  return rows.map((r) => r.activity_id);
}

async function ownedSince(mark: string, ids: readonly string[]): Promise<string[]> {
  return (await raisedSince(h, mark, 'records.owner.assigned'))
    .filter((e) => e.recordId !== null && ids.includes(e.recordId))
    .map((e) => `${e.userId ?? '?'} owns ${e.recordId ?? '?'}`)
    .sort();
}

async function bulkOwner(d: Driver, tool: 'opportunities.bulk.start' | 'records.bulk.start', ids: string[], to: string | null, batch?: { size: number; everyMinutes: number }): Promise<string> {
  const input = { ...(tool === 'records.bulk.start' ? { kind: 'contact' } : {}), selection: { ids }, action: { type: 'update', field: 'ownerId', value: to }, ...(batch ? { batch } : {}) };
  return ok<{ id: string }>(await d.call(tool, input), `${tool} giving ${ids.length} to ${String(to)}`).id;
}

describe('undo round trips', () => {
  const single: [string, Owners, 'opportunity' | 'contact', 'opportunities.undo' | 'activity-log.undo', () => Driver][] = [
    ['in step, the Opportunity given to Kim, opportunities.undo over REST', IN_STEP, 'opportunity', 'opportunities.undo', owner],
    ['ownerFollowsContact, the Opportunity given to Kim, opportunities.undo over the CLI', OWNER_FOLLOWS, 'opportunity', 'opportunities.undo', cli],
    ['every setting synced, the Opportunity given to Kim, activity-log.undo over MCP', ALL_SYNC, 'opportunity', 'activity-log.undo', mcp],
    ['in step, the Contact given to Kim, activity-log.undo over REST', IN_STEP, 'contact', 'activity-log.undo', owner],
    ['contactOwnerFollows, the Contact given to Kim, activity-log.undo over the CLI', CONTACT_OWNER_FOLLOWS, 'contact', 'activity-log.undo', cli],
    ['every setting synced, the Contact given to Kim, activity-log.undo over MCP', ALL_SYNC, 'contact', 'activity-log.undo', mcp],
  ];
  for (const [name, s, side, tool, d] of single) {
    it(`a single change (${name}): the undo puts back both sides' owners and followers in one step, and its undo puts the change back`, async () => {
      const { sam, kim } = cast(h);
      const f = await family(h, p, sam, s);
      const before = await ofFamily(f);
      const changed = entryOfCall(await owner().call(side === 'opportunity' ? 'opportunities.owner.set' : 'records.owner.set', { recordId: side === 'opportunity' ? f.o : f.c, ownerId: kim }), 'the change');
      const after = await ofFamily(f);
      expect(after, 'the change moved more than its own Record').not.toEqual({ ...before, [side === 'opportunity' ? 'o' : 'c']: after[side === 'opportunity' ? 'o' : 'c'] });
      const mark = await eventMark(h);
      const undone = ok<UndoOut>(await d().call(tool, { entryId: changed }), `undoing with ${tool}`);
      expect({ conflicts: undone.conflicts, held: await ofFamily(f) }).toEqual({ conflicts: [], held: before });
      const redone = ok<UndoOut>(await d().call(tool, { entryId: undone.entryId }), `redoing with ${tool}`);
      expect({ conflicts: redone.conflicts, held: await ofFamily(f) }).toEqual({ conflicts: [], held: after });
      expect(await followedSince(h, mark), 'an undo or a redo tells no one they follow').toEqual([]);
    });
  }

  it('an edit to the Contact since the change: the undo answers it as a conflict and leaves it as it is', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const changed = entryOfCall(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), 'the change');
    ok(await owner().call('contacts.update', { id: f.c, city: 'Portland' }), 'editing the Contact since');
    const undone = ok<UndoOut>(await owner().call('opportunities.undo', { entryId: changed }), 'undoing');
    expect({ conflicts: undone.conflicts.map((c) => c.recordId), held: await people(h, { c: f.c, o: f.o }) }).toEqual({ conflicts: [f.c], held: { c: { ownerId: kim, followerIds: [] }, o: { ownerId: sam, followerIds: [] } } });
  });

  it('a bulk job over Opportunities, every setting synced: opportunities.undo of its batch puts every Opportunity and Contact back, and the redo puts the job\'s change back', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, ALL_SYNC);
    const ids = Object.fromEntries(fams.flatMap((f, i) => [[`c${i}`, f.c], [`o${i}`, f.o], [`w${i}`, f.w]]));
    const before = await people(h, ids);
    const jobId = await bulkOwner(owner(), 'opportunities.bulk.start', fams.map((f) => f.o), kim);
    await drain(h);
    expect((await job(owner(), jobId)).status).toBe('finished');
    const after = await people(h, ids);
    expect(fams.map((_, i) => after[`c${i}`]?.ownerId)).toEqual([kim, kim, kim]);
    const [batch] = await batchEntries(jobId);
    if (!batch) throw new Error('no batch entry');
    const mark = await eventMark(h);
    const undone = ok<UndoOut>(await owner().call('opportunities.undo', { entryId: batch }), 'undoing the batch');
    expect({ conflicts: undone.conflicts, held: await people(h, ids) }).toEqual({ conflicts: [], held: before });
    const redone = ok<UndoOut>(await cli().call('opportunities.undo', { entryId: undone.entryId }), 'redoing the batch');
    expect({ conflicts: redone.conflicts, held: await people(h, ids) }).toEqual({ conflicts: [], held: after });
    expect({ followed: await followedSince(h, mark), summaries: await summariesSince(h, mark) }).toEqual({ followed: [], summaries: [] });
  });

  it('a bulk job over Contacts, contactOwnerFollows and in step: activity-log.undo of its batch puts back every Contact and Opportunity, owners and followers; the redo puts it back', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, { ...CONTACT_OWNER_FOLLOWS, allowDifferentOwners: false });
    const ids = Object.fromEntries(fams.flatMap((f, i) => [[`c${i}`, f.c], [`o${i}`, f.o], [`w${i}`, f.w]]));
    const before = await people(h, ids);
    const jobId = await bulkOwner(cli(), 'records.bulk.start', fams.map((f) => f.c), kim);
    await drain(h);
    const after = await people(h, ids);
    expect(fams.map((_, i) => [after[`o${i}`]?.ownerId, after[`w${i}`]?.followerIds])).toEqual(fams.map(() => [kim, [kim]]));
    const [batch] = await batchEntries(jobId);
    if (!batch) throw new Error('no batch entry');
    const undone = ok<UndoOut>(await cli().call('activity-log.undo', { entryId: batch }), 'undoing the batch');
    expect({ conflicts: undone.conflicts, held: await people(h, ids) }).toEqual({ conflicts: [], held: before });
    const redone = ok<UndoOut>(await cli().call('activity-log.undo', { entryId: undone.entryId }), 'redoing the batch');
    expect({ conflicts: redone.conflicts, held: await people(h, ids) }).toEqual({ conflicts: [], held: after });
  });

  it('an import updating and adding, every setting synced and ownerFollowsContact: its undo puts the known Contacts back and trashes what it made; the redo brings it all back', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 2; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, { ...ALL_SYNC, allowDifferentOwners: true });
    const newEmail = email('imported');
    const imported = await importRows(owner(), {
      fileName: 'autumn-reassignments.csv',
      contentBase64: csv([
        ['name', 'email', 'first', 'owner'],
        ['', await emailOfContact(fams[0]?.c ?? ''), '', emailOf(h, 'Kim')],
        ['', await emailOfContact(fams[1]?.c ?? ''), '', emailOf(h, 'Kim')],
        [deal(), newEmail, 'Wendell', emailOf(h, 'Kim')],
      ]),
      pipelineId: p.id,
      mapping: { name: 'name', email: 'email', first: 'firstName', owner: 'ownerEmail' },
    });
    expect(imported.results.map((r) => r.outcome)).toEqual(['updated', 'updated', 'added']);
    const made = imported.results[2];
    if (!made?.opportunityId || !made.contactId) throw new Error('no added row');
    const entry = await (async () => {
      const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'opportunities.import.start' ORDER BY at DESC, id DESC LIMIT 1");
      return rows[0]?.id ?? '';
    })();
    const ids = { c0: fams[0]?.c ?? '', o0: fams[0]?.o ?? '', c1: fams[1]?.c ?? '', o1: fams[1]?.o ?? '', made: made.contactId, madeDeal: made.opportunityId };
    const after = await people(h, ids);
    expect(after).toEqual({
      c0: { ownerId: sam, followerIds: [kim] },
      o0: { ownerId: kim, followerIds: [] },
      c1: { ownerId: sam, followerIds: [kim] },
      o1: { ownerId: kim, followerIds: [] },
      made: { ownerId: null, followerIds: [kim] },
      madeDeal: { ownerId: kim, followerIds: [] },
    });
    const mark = await eventMark(h);
    const undone = ok<UndoOut>(await owner().call('activity-log.undo', { entryId: entry }), 'undoing the import');
    expect({
      conflicts: undone.conflicts,
      known: await people(h, { c0: ids.c0, o0: ids.o0, c1: ids.c1, o1: ids.o1 }),
      trashed: [(await held(h, ids.made)).deleted, (await held(h, ids.madeDeal)).deleted],
    }).toEqual({
      conflicts: [],
      known: { c0: { ownerId: sam, followerIds: [] }, o0: { ownerId: sam, followerIds: [] }, c1: { ownerId: sam, followerIds: [] }, o1: { ownerId: sam, followerIds: [] } },
      trashed: [true, true],
    });
    const redone = ok<UndoOut>(await owner().call('activity-log.undo', { entryId: undone.entryId }), 'redoing the import');
    expect({ conflicts: redone.conflicts, held: await people(h, ids), trashed: [(await held(h, ids.made)).deleted, (await held(h, ids.madeDeal)).deleted] }).toEqual({ conflicts: [], held: after, trashed: [false, false] });
    expect({ followed: await followedSince(h, mark), summaries: await summariesSince(h, mark) }, 'an undo or a redo of an import tells no one').toEqual({ followed: [], summaries: [] });
  });
});

describe('a Contact made by a nested contacts.create, then changed by a follow-on in the same entry', () => {
  for (const [name, s] of [
    ['ownerFollowsContact (a follower line)', OWNER_FOLLOWS],
    ['in step (an owner line)', IN_STEP],
    ['every setting synced', ALL_SYNC],
  ] as [string, Owners][]) {
    it(`opportunities.create with a newContact under ${name}: activity-log.undo trashes the Contact whole with the Opportunity, no conflict; the redo brings both back as the change left them`, async () => {
      const { kim } = cast(h);
      await setOwners(h, s);
      const created = await owner().call('opportunities.create', { name: deal(), pipelineId: p.id, stageId: p.stages[0]?.id, ownerId: kim, newContact: { ...person(), email: email('referral') } });
      const entry = entryOfCall(created, 'adding with a newContact');
      const made = ok<OpportunityOut>(created, 'adding');
      const c = made.contactId ?? '';
      const lines = await linesOf(h, entry);
      const shapes = lines.map((l) => [l.kind, l.recordId, l.before === null ? 'new' : l.after?.['sharedState'] === true ? 'shared' : 'whole'].join(' '));
      expect([...shapes].sort()).toEqual([`contact ${c} new`, `contact ${c} shared`, `opportunity ${made.id} new`].sort());
      expect(shapes.indexOf(`contact ${c} new`), 'the whole line comes first').toBeLessThan(shapes.indexOf(`contact ${c} shared`));
      const after = await people(h, { c, o: made.id });
      expect(code(await owner().call('opportunities.undo', { entryId: entry })), 'opportunities.undo: an entry that made a Contact is no Opportunities-only entry').toBe('not_found');
      expect(await people(h, { c, o: made.id }), 'and it changed nothing').toEqual(after);
      const undone = ok<UndoOut>(await owner().call('activity-log.undo', { entryId: entry }), 'undoing the create');
      expect({ conflicts: undone.conflicts, trashed: [(await held(h, c)).deleted, (await held(h, made.id)).deleted] }).toEqual({ conflicts: [], trashed: [true, true] });
      const redone = ok<UndoOut>(await owner().call('activity-log.undo', { entryId: undone.entryId }), 'redoing the create');
      expect({ conflicts: redone.conflicts, trashed: [(await held(h, c)).deleted, (await held(h, made.id)).deleted], held: await people(h, { c, o: made.id }) }).toEqual({
        conflicts: [],
        trashed: [false, false],
        held: after,
      });
    });
  }

  it('the import making a Contact for a row, ownerFollowsContact: its undo trashes that Contact whole; the redo brings it back followed', async () => {
    const { kim } = cast(h);
    const ownerId = null;
    await setOwners(h, OWNER_FOLLOWS);
    const imported = await importRows(owner(), {
      fileName: 'trade-show.csv',
      contentBase64: csv([
        ['name', 'email', 'first', 'owner'],
        [deal(), email('tradeshow'), 'Imogen', emailOf(h, 'Kim')],
      ]),
      pipelineId: q.id,
      mapping: { name: 'name', email: 'email', first: 'firstName', owner: 'ownerEmail' },
    });
    const row = imported.results[0];
    if (!row?.contactId || !row.opportunityId) throw new Error('no row');
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'opportunities.import.start' ORDER BY at DESC, id DESC LIMIT 1");
    const entry = rows[0]?.id ?? '';
    expect(await people(h, { c: row.contactId })).toEqual({ c: { ownerId, followerIds: [kim] } });
    const undone = ok<UndoOut>(await rest(h).call('activity-log.undo', { entryId: entry }), 'undoing');
    expect({ conflicts: undone.conflicts, trashed: (await held(h, row.contactId)).deleted }).toEqual({ conflicts: [], trashed: true });
    const redone = ok<UndoOut>(await rest(h).call('activity-log.undo', { entryId: undone.entryId }), 'redoing');
    expect({ conflicts: redone.conflicts, trashed: (await held(h, row.contactId)).deleted, held: await people(h, { c: row.contactId }) }).toEqual({ conflicts: [], trashed: false, held: { c: { ownerId, followerIds: [kim] } } });
  });
});

describe('who may undo a change and its follow-ons', () => {
  it("regression: Contacts view only is refused opportunities.undo of another person's Opportunity owner change whose follow-on moved a Contact, over REST, the CLI and MCP, and nothing changes", async () => {
    const { sam, kim } = cast(h);
    const out: Record<string, { code: string; held: unknown; after: unknown }> = {};
    for (const surface of ['rest', 'cli', 'mcp'] as const) {
      const f = await family(h, p, sam, ALL_SYNC);
      const changed = entryOfCall(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), "the Owner's change");
      const after = await ofFamily(f);
      const answered = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
        const d = surface === 'mcp' ? h.assistant('Sam', { subAccount: 'Acme' }).driver('mcp') : h.as('Sam', { subAccount: 'Acme' }).driver(surface);
        return code(await d.call('opportunities.undo', { entryId: changed }));
      });
      out[surface] = { code: answered, held: await ofFamily(f), after };
    }
    expect(Object.fromEntries(Object.entries(out).map(([k, v]) => [k, { code: v.code, unchanged: JSON.stringify(v.held) === JSON.stringify(v.after) }]))).toEqual({
      rest: { code: 'forbidden', unchanged: true },
      cli: { code: 'forbidden', unchanged: true },
      mcp: { code: 'forbidden', unchanged: true },
    });
  });

  it("control: activity-log.undo refuses Contacts view only the same undo; with Contacts edit too, opportunities.undo puts both back", async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const changed = entryOfCall(await owner().call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), "the Owner's change");
    const after = await ofFamily(f);
    const refused = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => code(await rest(h, 'Sam').call('activity-log.undo', { entryId: changed })));
    expect({ refused, held: await ofFamily(f) }).toEqual({ refused: 'forbidden', held: after });
    const undone = await asRole(h, 'Sam', BOTH, async () => ok<UndoOut>(await rest(h, 'Sam').call('opportunities.undo', { entryId: changed }), 'Sam undoing with both rights'));
    expect({ conflicts: undone.conflicts, c: (await held(h, f.c)).ownerId, o: (await held(h, f.o)).ownerId }).toEqual({ conflicts: [], c: sam, o: sam });
  });

  it("Contacts view only is refused opportunities.undo of the Owner's records.owner.set on a Contact that moved its Opportunities, and nothing changes", async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const changed = entryOfCall(await owner().call('records.owner.set', { recordId: f.c, ownerId: kim }), "the Owner's change to the Contact");
    const after = await ofFamily(f);
    const answered = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => code(await rest(h, 'Sam').call('opportunities.undo', { entryId: changed })));
    expect({ answered: answered === 'ok' ? 'ok' : 'refused', held: await ofFamily(f) }).toEqual({ answered: 'refused', held: after });
  });

  it('your own change needs only its tools: Sam on Opportunities rights with Contacts view undoes his own opportunities.owner.set, the Contact going back with it', async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const before = await ofFamily(f);
    const undone = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      const changed = entryOfCall(await rest(h, 'Sam').call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), "Sam's change");
      expect((await held(h, f.c)).ownerId, 'the follow-on moved the Contact Sam may not edit').toBe(kim);
      return ok<UndoOut>(await cli('Sam').call('opportunities.undo', { entryId: changed }), 'Sam undoing his own change');
    });
    expect({ conflicts: undone.conflicts, held: await ofFamily(f) }).toEqual({ conflicts: [], held: before });
  });

  it("judged on the rights held now: once Sam's Role keeps only view, his own change's undo is refused and nothing changes", async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const changed = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => entryOfCall(await rest(h, 'Sam').call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), "Sam's change"));
    const after = await ofFamily(f);
    const codes = await asRole(h, 'Sam', VIEW_ONLY, async () => [code(await rest(h, 'Sam').call('opportunities.undo', { entryId: changed })), code(await rest(h, 'Sam').call('activity-log.undo', { entryId: changed }))]);
    expect({ codes, held: await ofFamily(f) }).toEqual({ codes: ['forbidden', 'forbidden'], held: after });
  });

  it("a bulk job's starter, on Opportunities rights with Contacts view, undoes his own batch with no Contacts edit, the Contacts its follow-ons moved going back; Kim on the same Role is refused undoing his other batch, and nothing changes", async () => {
    const { sam, kim } = cast(h);
    const mine: Family[] = [];
    const theirs: Family[] = [];
    for (let i = 0; i < 2; i++) mine.push(await family(h, p, sam, DEFAULTS));
    for (let i = 0; i < 2; i++) theirs.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, IN_STEP);
    const ofAll = (fams: Family[]) => people(h, Object.fromEntries(fams.flatMap((f, i) => [[`c${i}`, f.c], [`o${i}`, f.o]])));
    const before = await ofAll(mine);
    const jobs = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => {
      const a = await bulkOwner(rest(h, 'Sam'), 'opportunities.bulk.start', mine.map((f) => f.o), kim);
      await drain(h);
      const b = await bulkOwner(rest(h, 'Sam'), 'opportunities.bulk.start', theirs.map((f) => f.o), kim);
      await drain(h);
      return { a, b };
    });
    const [batchA] = await batchEntries(jobs.a);
    const [batchB] = await batchEntries(jobs.b);
    if (!batchA || !batchB) throw new Error('a batch entry is missing');
    expect([...mine, ...theirs].map((f) => f.c).length).toBe(4);
    const afterB = await ofAll(theirs);
    expect(Object.values(afterB).every((r) => r.ownerId === kim), 'the follow-ons moved the Contacts to Kim').toBe(true);
    const other = await asRole(h, 'Kim', OPPORTUNITIES_ONLY, async () => code(await rest(h, 'Kim').call('opportunities.undo', { entryId: batchB })));
    expect({ other, held: await ofAll(theirs) }).toEqual({ other: 'forbidden', held: afterB });
    const undone = await asRole(h, 'Sam', OPPORTUNITIES_ONLY, async () => ok<UndoOut>(await rest(h, 'Sam').call('opportunities.undo', { entryId: batchA }), 'Sam undoing his own batch'));
    expect({ conflicts: undone.conflicts, held: await ofAll(mine) }).toEqual({ conflicts: [], held: before });
  });

  it("a Grant without the tool: Sam's assistant whose Grant no longer names opportunities.owner.set is refused undoing its own change; an agent whose Grant names only opportunities.undo is refused the Owner's", async () => {
    const { sam, kim } = cast(h);
    const f = await family(h, p, sam, ALL_SYNC);
    const assistant = h.assistant('Sam', { subAccount: 'Acme', tools: ['opportunities.owner.set', 'opportunities.undo'] });
    const changed = entryOfCall(await assistant.driver('mcp').call('opportunities.owner.set', { recordId: f.o, ownerId: kim }), "the assistant's change");
    const after = await ofFamily(f);
    h.grants.update(assistant.grant.id, { tools: ['opportunities.undo'] });
    const own = code(await assistant.driver('mcp').call('opportunities.undo', { entryId: changed }));
    expect({ own, held: await ofFamily(f) }).toEqual({ own: 'forbidden', held: after });

    const g = await family(h, p, sam, ALL_SYNC);
    const theirs = entryOfCall(await owner().call('opportunities.owner.set', { recordId: g.o, ownerId: kim }), "the Owner's change");
    const afterTheirs = await ofFamily(g);
    const other = code(await h.assistant('Sam', { subAccount: 'Acme', tools: ['opportunities.undo'] }).driver('mcp').call('opportunities.undo', { entryId: theirs }));
    expect({ other, held: await ofFamily(g) }).toEqual({ other: 'forbidden', held: afterTheirs });
    h.grants.update(assistant.grant.id, { tools: ['opportunities.owner.set', 'opportunities.undo'] });
    const undone = ok<UndoOut>(await assistant.driver('mcp').call('opportunities.undo', { entryId: changed }), 'undoing with the tool named again');
    expect({ conflicts: undone.conflicts, c: (await held(h, f.c)).ownerId }).toEqual({ conflicts: [], c: sam });
  });
});

describe('one summary per follower per bulk job or import, never one per Record', () => {
  it('a bulk job over Opportunities, ownerFollowsContact: "You now follow 3 Contacts" once to Kim, no records.follower.added', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, OWNER_FOLLOWS);
    const mark = await eventMark(h);
    await bulkOwner(owner(), 'opportunities.bulk.start', fams.map((f) => f.o), kim);
    await drain(h);
    expect(fams.map((f) => f.c).every(Boolean)).toBe(true);
    expect({ summaries: await summariesSince(h, mark), followed: await followedSince(h, mark) }).toEqual({ summaries: [{ userId: kim, title: 'You now follow 3 Contacts' }], followed: [] });
  });

  it('a bulk job over Contacts, contactOwnerFollows: "You now follow 6 Opportunities" once to Kim', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, CONTACT_OWNER_FOLLOWS);
    const mark = await eventMark(h);
    await bulkOwner(owner(), 'records.bulk.start', fams.map((f) => f.c), kim);
    await drain(h);
    expect({ summaries: await summariesSince(h, mark), followed: await followedSince(h, mark) }).toEqual({ summaries: [{ userId: kim, title: 'You now follow 6 Opportunities' }], followed: [] });
  });

  it('a batched job, one Record a batch: one summary when the last batch ends, counting every batch, a Contact two of its Opportunities lead to counted once', async () => {
    const { sam, kim } = cast(h);
    const a = await family(h, p, sam, DEFAULTS);
    const sibling = (await opening(h, q, a.c, sam)).id;
    const b = await family(h, p, sam, DEFAULTS);
    await setOwners(h, OWNER_FOLLOWS);
    const mark = await eventMark(h);
    const jobId = await bulkOwner(owner(), 'opportunities.bulk.start', [a.o, sibling, b.o], kim, { size: 1, everyMinutes: 60 });
    await drain(h);
    const afterFirst = await summariesSince(h, mark);
    for (let i = 0; i < 2; i++) {
      await dueNow(h, jobId);
      await drain(h);
    }
    expect((await job(owner(), jobId)).status).toBe('finished');
    expect({ afterFirst, summaries: await summariesSince(h, mark), followed: await followedSince(h, mark) }).toEqual({ afterFirst: [], summaries: [{ userId: kim, title: 'You now follow 2 Contacts' }], followed: [] });
  });

  it('cancelled after its first batch: one summary at the cancel, with what it did; cancelling again adds none', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, OWNER_FOLLOWS);
    const mark = await eventMark(h);
    const jobId = await bulkOwner(owner(), 'opportunities.bulk.start', fams.map((f) => f.o), kim, { size: 1, everyMinutes: 60 });
    await drain(h);
    ok(await cli().call('opportunities.bulk.cancel', { id: jobId }), 'cancelling');
    ok(await owner().call('opportunities.bulk.cancel', { id: jobId }), 'cancelling again');
    expect((await job(owner(), jobId)).status).toBe('cancelled');
    expect({ summaries: await summariesSince(h, mark), followed: await followedSince(h, mark) }).toEqual({ summaries: [{ userId: kim, title: 'You now follow 1 Contact' }], followed: [] });
  });

  it('stopped because its starter lost the right: one summary when it stops, with what it did', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, OWNER_FOLLOWS);
    const mark = await eventMark(h);
    const jobId = await asRole(h, 'Sam', BOTH, async () => {
      const id = await bulkOwner(rest(h, 'Sam'), 'opportunities.bulk.start', fams.map((f) => f.o), kim, { size: 1, everyMinutes: 60 });
      await drain(h);
      return id;
    });
    await asRole(h, 'Sam', VIEW_ONLY, async () => {
      await dueNow(h, jobId);
      await drain(h);
    });
    const done = await job(owner(), jobId);
    expect({ status: done.status, done: done.done, failed: done.failed }).toEqual({ status: 'finished', done: 1, failed: 2 });
    expect({ summaries: await summariesSince(h, mark), followed: await followedSince(h, mark) }).toEqual({ summaries: [{ userId: kim, title: 'You now follow 1 Contact' }], followed: [] });
  });

  it('a job whose owner changes made no one a follower, in step: one summary to Kim for the Contacts she now owns, no records.owner.assigned for them', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 2; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, IN_STEP);
    const mark = await eventMark(h);
    await bulkOwner(owner(), 'opportunities.bulk.start', fams.map((f) => f.o), kim);
    await drain(h);
    const contacts: (string | null)[] = [];
    for (const f of fams) contacts.push((await held(h, f.c)).ownerId);
    expect({ summaries: await summariesSince(h, mark), contacts, perContact: await ownedSince(mark, fams.map((f) => f.c)), followed: await followedSince(h, mark) }).toEqual({
      summaries: [{ userId: kim, title: 'You are now the owner of 2 Contacts' }],
      contacts: fams.map(() => kim),
      perContact: [],
      followed: [],
    });
  });

  it('a bulk job over Contacts, every setting synced: one summary to Kim for the Opportunities she now owns and those she now follows, nothing per Record', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, ALL_SYNC);
    const mark = await eventMark(h);
    await bulkOwner(owner(), 'records.bulk.start', fams.map((f) => f.c), kim);
    await drain(h);
    const opportunities = fams.flatMap((f) => [f.o, f.w]);
    expect({ summaries: await summariesSince(h, mark), perOpportunity: await ownedSince(mark, opportunities), followed: await followedSince(h, mark) }).toEqual({
      summaries: [{ userId: kim, title: 'You are now the owner of 3 Opportunities and follow 3 Opportunities' }],
      perOpportunity: [],
      followed: [],
    });
  });

  it('an import in step: one summary to Kim for the Contacts its rows made her the owner of, no records.owner.assigned for them', async () => {
    const { sam, kim } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 2; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, IN_STEP);
    const mark = await eventMark(h);
    const rows: string[][] = [['email', 'owner']];
    for (const f of fams) rows.push([await emailOfContact(f.c), emailOf(h, 'Kim')]);
    ok(await owner().call('opportunities.import.start', { fileName: 'handover.csv', contentBase64: csv(rows), pipelineId: p.id, mapping: { email: 'email', owner: 'ownerEmail' } }), 'importing');
    const contacts: (string | null)[] = [];
    for (const f of fams) contacts.push((await held(h, f.c)).ownerId);
    expect({ summaries: await summariesSince(h, mark), contacts, perContact: await ownedSince(mark, fams.map((f) => f.c)) }).toEqual({
      summaries: [{ userId: kim, title: 'You are now the owner of 2 Contacts' }],
      contacts: fams.map(() => kim),
      perContact: [],
    });
  });

  it('an import, ownerFollowsContact: one summary to Kim for every Contact it made her follow, none per row; Acme Admin, named on one row, gets his own', async () => {
    const { sam, kim, admin } = cast(h);
    const fams: Family[] = [];
    for (let i = 0; i < 3; i++) fams.push(await family(h, p, sam, DEFAULTS));
    await setOwners(h, OWNER_FOLLOWS);
    const mark = await eventMark(h);
    const rows: string[][] = [['email', 'owner']];
    for (const f of fams.slice(0, 2)) rows.push([await emailOfContact(f.c), emailOf(h, 'Kim')]);
    rows.push([await emailOfContact(fams[2]?.c ?? ''), emailOf(h, 'Acme Admin')]);
    ok(await mcp().call('opportunities.import.start', { fileName: 'territory-split.csv', contentBase64: csv(rows), pipelineId: p.id, mapping: { email: 'email', owner: 'ownerEmail' } }), 'importing');
    const summaries = (await summariesSince(h, mark)).sort((x, y) => String(x.userId).localeCompare(String(y.userId)));
    const want = [
      { userId: kim, title: 'You now follow 2 Contacts' },
      { userId: admin, title: 'You now follow 1 Contact' },
    ].sort((x, y) => x.userId.localeCompare(y.userId));
    expect({ summaries, followed: await followedSince(h, mark) }).toEqual({ summaries: want, followed: [] });
  });
});

