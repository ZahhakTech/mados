// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import {
  OWNER,
  asAssigned,
  assignedOnlyHolds,
  code,
  contact,
  entryAbout,
  eventTypes,
  folder,
  fresh,
  getOpportunity,
  getTask,
  limitedPipelineHidden,
  moveUndoRoundTrips,
  newestEntry,
  ok,
  openOf,
  opportunity,
  otherTenantsSeeNothing,
  pipeline,
  privateProjectHidden,
  project,
  rest,
  said,
  stage,
  storedOpportunity,
  task,
  undo,
  userId,
  waitsHold,
  wonRevenueRaised,
  type OpportunityOut,
  type PipelineOut,
  type ProjectOut,
  type TaskOut,
} from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, b64, bootRecords, drain, job, loggedBy, type JobResult } from './attack-records.ts';
import { company } from './attack-companies.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
});
afterAll(async () => {
  await h.close();
});

const sam = () => rest(h, 'Sam');
const kim = () => rest(h, 'Kim');
const owner = () => rest(h);

async function limitedToKim(): Promise<{ p: PipelineOut; deal: OpportunityOut }> {
  const p = await pipeline(h);
  const deal = await opportunity(h, p, { name: fresh('Secret deal'), value: { amountMicros: 4_200_000_000 } });
  ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting it to Kim');
  return { p, deal };
}

describe('Opportunities and Tasks of another Sub-account or Account', () => {
  it('are missing to every tool, on every surface, and nothing is written', async () => {
    await otherTenantsSeeNothing(h);
  });

  it('a Task cannot wait on, and an Opportunity cannot be for, a Record of another Sub-account', async () => {
    const birchTask = await task(h, {}, rest(h, OWNER, 'Birch'));
    const mine = await task(h);
    expect(code(await owner().call('tasks.dependencies.add', { taskId: mine.id, waitsOnId: birchTask.id }))).toBe('not_found');
    const birchContact = await contact(h, {}, rest(h, OWNER, 'Birch'));
    const p = await pipeline(h);
    expect(code(await owner().call('opportunities.create', { name: 'X', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: birchContact.id }))).toBe('not_found');
    const birchPipeline = await pipeline(h, ['A'], 'Birch');
    const deal = await opportunity(h, p);
    expect(code(await owner().call('opportunities.move', { id: deal.id, pipelineId: birchPipeline.id, stageId: birchPipeline.stages[0]?.id }))).toBe('not_found');
    expect((await getTask(h, mine.id)).waitsOn).toEqual([]);
  });
});

describe('a pipeline limited to chosen Users', () => {
  it('hides the pipeline and its Opportunities from Sam on every Opportunities read, except one he owns', async () => {
    await limitedPipelineHidden(h);
  });

  it('regression: records.owner.set lets Sam take an Opportunity of a pipeline limited to Kim, and then read it', async () => {
    const { deal } = await limitedToKim();
    const taken = await sam().call('records.owner.set', { recordId: deal.id, ownerId: userId(h, 'Sam') });
    expect(code(taken), said(taken)).toBe('not_found');
    expect(code(await sam().call('opportunities.get', { id: deal.id }))).toBe('not_found');
  });

  it("regression: activity-log.list shows Sam the name and value of an Opportunity in a pipeline limited to Kim", async () => {
    const { deal } = await limitedToKim();
    const log = await sam().call('activity-log.list', { recordId: deal.id, limit: 200 });
    expect(code(log), said(log)).toBe('not_found');
  });

  it('regression: records.bulk.start tags Opportunities of a pipeline limited to Kim for Sam, who may not see them', async () => {
    const { deal } = await limitedToKim();
    const started = await sam().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action: { type: 'tags.add', tags: ['sam-was-here'] } });
    await drain(h);
    const now = await getOpportunity(h, deal.id);
    expect(now.tags.map((t) => t.name), said(started)).not.toContain('sam-was-here');
  });

  it("regression: Sam, who may not manage Opportunities' settings, undoes the Owner's limit on a pipeline and opens it to everyone", async () => {
    const { p, deal } = await limitedToKim();
    const outcome = await undo(sam(), await entryAbout(h, 'pipelines.visibility.set', p.id));
    expect(code(outcome), said(outcome)).toBe('forbidden');
    expect(code(await sam().call('opportunities.get', { id: deal.id }))).toBe('not_found');
  });

  it("regression: Sam undoes the Owner's change to the lost reasons, though he may not manage Opportunities' settings", async () => {
    const reasons = ['Price', 'Timing', fresh('Budget cut')];
    ok(await owner().call('opportunities.lost-reasons.update', { reasons }), 'the Owner changing the lost reasons');
    const outcome = await undo(sam(), await newestEntry(h, 'opportunities.lost-reasons.update'));
    expect(code(outcome), said(outcome)).toBe('forbidden');
  });

  it('the Admin sees it, and opening it again shows it to Sam', async () => {
    const { p, deal } = await limitedToKim();
    ok(await rest(h, 'Acme Admin').call('opportunities.list', { pipelineId: p.id }), 'the Admin reading the board');
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: null }), 'opening it');
    ok(await sam().call('opportunities.get', { id: deal.id }), 'Sam reading it once open');
  });
});

describe('the seeded "assigned to me only" Role', () => {
  it('Kim sees only her own Opportunities and the Tasks she is assigned to', async () => {
    await assignedOnlyHolds(h);
  });

  it("regression: refusing Kim a second open Opportunity names, by name and id, another User's Opportunity she may not see", async () => {
    const p = await pipeline(h);
    const kimId = userId(h, 'Kim');
    const theirs = await opportunity(h, p, { name: fresh('Hidden deal') });
    ok(await owner().call('records.owner.set', { recordId: theirs.contactId, ownerId: kimId }), "making the Contact Kim's");
    await asAssigned(h, 'Kim', async () => {
      const refused = await kim().call('opportunities.create', { name: 'Mine', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: theirs.contactId, ownerId: kimId });
      expect(code(refused)).toBe('invalid_input');
      expect(said(refused)).not.toContain(theirs.id);
      expect(said(refused)).not.toContain(theirs.name);
    });
  });

  it('regression: an Opportunity Kim adds without an owner is not hers, so she cannot read it back', async () => {
    const p = await pipeline(h);
    const c = await contact(h, { ownerId: userId(h, 'Kim') });
    await asAssigned(h, 'Kim', async () => {
      const made = ok<OpportunityOut>(await kim().call('opportunities.create', { name: 'Kims', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id }), 'Kim adding');
      expect(code(await kim().call('opportunities.get', { id: made.id }))).toBe('ok');
    });
  });

  it('regression: a Task Kim adds with no assignee is neither assigned to her nor hers, so she cannot read it back', async () => {
    await asAssigned(h, 'Kim', async () => {
      const made = ok<TaskOut>(await kim().call('tasks.create', { title: 'Kims' }), 'Kim adding');
      expect(code(await kim().call('tasks.get', { id: made.id }))).toBe('ok');
    });
  });

  it('regression: Kim, assigned to a Task under "assigned to me only", cannot add a note to it', async () => {
    const t = await task(h, { assigneeIds: [userId(h, 'Kim')] });
    await asAssigned(h, 'Kim', async () => {
      ok(await kim().call('tasks.get', { id: t.id }), 'Kim reading her Task');
      const note = await kim().call('records.notes.create', { recordIds: [t.id], body: 'Started' });
      expect(code(note), said(note)).toBe('ok');
    });
  });
});

describe('one open Opportunity per Contact in a pipeline', () => {
  it('a second one is refused, and moving or reopening into a pipeline where the Contact has one is refused', async () => {
    const p = await pipeline(h);
    const other = await pipeline(h);
    const first = await opportunity(h, p);
    const second = await owner().call('opportunities.create', { name: 'Again', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: first.contactId });
    expect(code(second)).toBe('invalid_input');
    const elsewhere = await opportunity(h, other, { contactId: first.contactId });
    expect(code(await owner().call('opportunities.move', { id: elsewhere.id, pipelineId: p.id, stageId: p.stages[0]?.id }))).toBe('invalid_input');
    ok(await owner().call('opportunities.status.set', { id: first.id, status: 'lost', lostReason: 'Price' }), 'losing the first');
    await opportunity(h, p, { contactId: first.contactId });
    expect(code(await owner().call('opportunities.status.set', { id: first.id, status: 'open' }))).toBe('invalid_input');
    expect(await openOf(h, first.contactId ?? '', p.id)).toHaveLength(1);
  });

  it('regression: five adds at once for the same Contact and pipeline leave more than one open Opportunity', async () => {
    const p = await pipeline(h);
    const counts: number[] = [];
    for (let round = 0; round < 5; round++) {
      const c = await contact(h);
      await Promise.all(Array.from({ length: 5 }, (_, i) => owner().call('opportunities.create', { name: `Race ${i}`, pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id })));
      counts.push((await openOf(h, c.id, p.id)).length);
    }
    expect(counts).toEqual([1, 1, 1, 1, 1]);
  });

  it('regression: five upserts at once for the same Contact add more than one open Opportunity', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    await Promise.all(Array.from({ length: 5 }, (_, i) => owner().call('opportunities.upsert', { name: `Form ${i}`, pipelineId: p.id, contactId: c.id })));
    expect(await openOf(h, c.id, p.id)).toHaveLength(1);
  });

  it('regression: restoring an open Opportunity from the trash gives its Contact a second open one in the pipeline', async () => {
    const p = await pipeline(h);
    const first = await opportunity(h, p);
    ok(await owner().call('opportunities.delete', { id: first.id }), 'deleting it');
    await opportunity(h, p, { contactId: first.contactId });
    const restored = await owner().call('opportunities.restore', { id: first.id });
    expect(code(restored), said(restored)).toBe('invalid_input');
    expect(await openOf(h, first.contactId ?? '', p.id)).toHaveLength(1);
  });

  it("regression: undoing a win, after the Contact got a new open Opportunity, gives the Contact two open ones", async () => {
    const p = await pipeline(h);
    const first = await opportunity(h, p);
    ok(await owner().call('opportunities.status.set', { id: first.id, status: 'won' }), 'winning it');
    await opportunity(h, p, { contactId: first.contactId });
    await undo(owner(), await entryAbout(h, 'opportunities.status.set', first.id));
    expect(await openOf(h, first.contactId ?? '', p.id)).toHaveLength(1);
  });
});

describe('won and lost, and the won-revenue figure', () => {
  it('winning and reopening each raise the figure; a lost reason must be one of the list', async () => {
    await wonRevenueRaised(h);
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    expect(code(await owner().call('opportunities.status.set', { id: deal.id, status: 'lost', lostReason: 'Aliens' }))).toBe('invalid_input');
    expect(code(await owner().call('opportunities.status.set', { id: deal.id, status: 'open', closedOn: '2027-01-01' }))).toBe('ok');
  });

  it('status changes and value edits racing on one Opportunity each act once, in turn: the version counts every success', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amountMicros: 1_000_000 } });
    const outcomes = await Promise.all([
      owner().call('opportunities.status.set', { id: deal.id, status: 'won' }),
      owner().call('opportunities.status.set', { id: deal.id, status: 'lost', lostReason: 'Price' }),
      owner().call('opportunities.update', { id: deal.id, value: { amountMicros: 2_000_000 } }),
      owner().call('opportunities.update', { id: deal.id, value: { amountMicros: 3_000_000 } }),
      owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }),
    ]);
    const succeeded = outcomes.filter((o) => o.ok).length;
    const now = await storedOpportunity(h, deal.id);
    expect(Number(now?.version)).toBe(deal.version + succeeded);
    const entries = await h.pools.admin.query<{ n: string }>(
      "SELECT count(*) AS n FROM activity_log e WHERE EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $1) AND e.action <> 'opportunities.create'",
      [deal.id],
    );
    expect(Number(entries.rows[0]?.n)).toBe(succeeded);
  });

  it('regression: undoing a win takes the won value away without raising the won-revenue figure', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amountMicros: 8_000_000 } });
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning');
    const undone = ok<{ entryId: string }>(await undo(owner(), await entryAbout(h, 'opportunities.status.set', deal.id)), 'undoing the win');
    expect((await getOpportunity(h, deal.id)).status).toBe('open');
    expect(await eventTypes(h, undone.entryId)).toContain('opportunities.won-revenue');
  });

  it('regression: a board stage holding two Opportunities of 5 billion each cannot be read', async () => {
    const p = await pipeline(h);
    for (let i = 0; i < 2; i++) await opportunity(h, p, { value: { amountMicros: 5_000_000_000_000_000 } });
    const board = await owner().call('opportunities.list', { pipelineId: p.id });
    expect(code(board), said(board)).toBe('ok');
  });
});

describe('stages, stage deletes and bulk moves', () => {
  it('removing a stage that holds Opportunities needs moveTo; the move takes live and trashed ones and undoes with the stage', async () => {
    const p = await pipeline(h);
    const live = await opportunity(h, p, { stageId: stage(p, 'Proposal') });
    const gone = await opportunity(h, p, { stageId: stage(p, 'Proposal') });
    ok(await owner().call('opportunities.delete', { id: gone.id }), 'trashing one');
    const kept = p.stages.filter((s) => s.name !== 'Proposal').map((s) => ({ id: s.id, name: s.name }));
    expect(code(await owner().call('pipelines.update', { id: p.id, stages: kept }))).toBe('invalid_input');
    ok(await owner().call('pipelines.update', { id: p.id, stages: kept, moveTo: { [stage(p, 'Proposal')]: stage(p, 'New') } }), 'removing Proposal');
    expect((await storedOpportunity(h, live.id))?.stage_id).toBe(stage(p, 'New'));
    expect((await storedOpportunity(h, gone.id))?.stage_id).toBe(stage(p, 'New'));
    const restored = ok<OpportunityOut>(await owner().call('opportunities.restore', { id: gone.id }), 'restoring the trashed one');
    expect(restored.stageId).toBe(stage(p, 'New'));
    ok(await owner().call('opportunities.delete', { id: gone.id }), 'trashing it again');
    const undone = ok<{ conflicts: unknown[] }>(await undo(owner(), await entryAbout(h, 'pipelines.update', p.id)), 'undoing the removal');
    expect(undone.conflicts).toHaveLength(1);
    expect((await storedOpportunity(h, live.id))?.stage_id).toBe(stage(p, 'Proposal'));
  });

  it('regression: undoing a pipelines.update that added a stage, after an Opportunity moved into it, leaves the Opportunity in a stage the pipeline no longer has', async () => {
    const p = await pipeline(h, ['New']);
    const deal = await opportunity(h, p);
    const grown = ok<PipelineOut>(await owner().call('pipelines.update', { id: p.id, stages: [{ id: stage(p, 'New'), name: 'New' }, { name: 'Late' }] }), 'adding Late');
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(grown, 'Late') }), 'moving into Late');
    await undo(owner(), await entryAbout(h, 'pipelines.update', p.id));
    const now = ok<PipelineOut>(await owner().call('pipelines.get', { id: p.id }), 'reading the pipeline');
    const at = (await storedOpportunity(h, deal.id))?.stage_id;
    expect(now.stages.map((s) => s.id)).toContain(at);
  });

  it('regression: undoing a pipeline\'s creation, after Opportunities were added to it, leaves them live in a deleted pipeline', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    await undo(owner(), await entryAbout(h, 'pipelines.create', p.id));
    const pipelineNow = await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM pipelines WHERE id = $1', [p.id]);
    const dealNow = await storedOpportunity(h, deal.id);
    expect(pipelineNow.rows[0]?.deleted_at === null || dealNow?.deleted_at !== null).toBe(true);
  });

  it('regression: a bulk move of Opportunities to a stage through records.bulk.start, as the contract says, is refused', async () => {
    const p = await pipeline(h);
    const deals = [await opportunity(h, p), await opportunity(h, p)];
    const started = await owner().call('records.bulk.start', { kind: 'opportunity', selection: { ids: deals.map((d) => d.id) }, action: { type: 'update', field: 'stageId', value: stage(p, 'Proposal') } });
    expect(code(started), said(started)).toBe('ok');
    await drain(h);
    for (const d of deals) expect((await storedOpportunity(h, d.id))?.stage_id).toBe(stage(p, 'Proposal'));
  });

  it('a pipeline delete takes 120 Opportunities to the trash in one entry and its restore brings exactly them back', async () => {
    const p = await pipeline(h);
    const earlier = await opportunity(h, p);
    ok(await owner().call('opportunities.delete', { id: earlier.id }), 'trashing one first');
    const ids: string[] = [];
    for (let i = 0; i < 120; i++) ids.push((await opportunity(h, p)).id);
    const deleted = ok<{ opportunities: number }>(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline');
    expect(deleted.opportunities).toBe(120);
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring it');
    const live = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities o JOIN records r ON r.id = o.id WHERE o.pipeline_id = $1 AND r.deleted_at IS NULL', [p.id]);
    expect(Number(live.rows[0]?.n)).toBe(120);
    expect((await storedOpportunity(h, earlier.id))?.deleted_at).not.toBeNull();
  });
});

describe('undo', () => {
  it('undoing a move puts it back, and a later edit makes it a conflict', async () => {
    await moveUndoRoundTrips(h);
  });

  it('regression: deleting a Contact takes its Opportunity to the trash with no Activity log line for the Opportunity', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    ok(await owner().call('contacts.delete', { id: deal.contactId }), 'deleting the Contact');
    expect((await storedOpportunity(h, deal.id))?.deleted_at).not.toBeNull();
    const entry = await entryAbout(h, 'contacts.delete', deal.contactId ?? '');
    const lines = await h.pools.admin.query<{ record_id: string }>('SELECT record_id FROM activity_log_lines WHERE entry_id = $1', [entry]);
    expect(lines.rows.map((r) => r.record_id)).toContain(deal.id);
  });

  it('regression: choosing no board card fields where none were chosen is kept: opportunities.board.cards.set { fields: [] } for a User with no choice writes no Activity log entry', async () => {
    const p = await pipeline(h, ['New'], 'Cedar');
    const cedar = rest(h, 'Cedar Admin', 'Cedar');
    const board = async () => ok<{ cardFields?: string[] }>(await cedar.call('opportunities.list', { pipelineId: p.id }), "reading Cedar Admin's board").cardFields;
    expect(await board(), "Cedar Admin's board cards show no fields").toEqual([]);
    const { outcome, entries, lines } = await loggedBy(h, 'opportunities.board.cards.set', () => cedar.call('opportunities.board.cards.set', { fields: [] }));
    expect(outcome.ok ? (outcome.data as { fields: string[] }).fields : said(outcome), 'it succeeds, choosing no fields').toEqual([]);
    expect(await board(), 'the board still shows none').toEqual([]);
    expect({ entries, lines }, 'what already held is kept: no entry, no line').toEqual({ entries: 0, lines: [] });
  });

  it('regression: refusing several open Opportunities where that is already the rule is kept: opportunities.settings.update { severalOpen: false } in a Sub-account with no settings saved writes no Activity log entry', async () => {
    const cedar = rest(h, 'Cedar Admin', 'Cedar');
    const saved = await h.pools.admin.query('SELECT 1 FROM opportunity_settings WHERE sub_account_id = $1', [h.world.subAccount('Cedar').id]);
    expect(saved.rows.length, 'Cedar has saved no Opportunities settings: one open Opportunity per Contact').toBe(0);
    const { outcome, entries, lines } = await loggedBy(h, 'opportunities.settings.update', () => cedar.call('opportunities.settings.update', { severalOpen: false }));
    expect(outcome.ok ? outcome.data : said(outcome), 'it succeeds, one open Opportunity per Contact').toMatchObject({ severalOpen: false });
    expect({ entries, lines }, 'what already held is kept: no entry, no line').toEqual({ entries: 0, lines: [] });
  });
});

describe('imports', () => {
  const start = (csv: string, p: PipelineOut, mapping: Record<string, string | null>) =>
    owner().call('opportunities.import.start', { fileName: 'deals.csv', contentBase64: b64(csv), pipelineId: p.id, mapping });

  it('regression: an import row without a value or stage column sets the matched open Opportunity to 0 and moves it back to the first stage', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const deal = await opportunity(h, p, { contactId: c.id, stageId: stage(p, 'Proposal'), value: { amountMicros: 5_000_000_000 } });
    ok(await start(`name,email\nRenamed deal,${c.email}\n`, p, { name: 'name', email: 'email' }), 'importing a new name');
    const now = await storedOpportunity(h, deal.id);
    expect(now?.name).toBe('Renamed deal');
    expect([now?.amount_micros, now?.stage_id]).toEqual(['5000000000', stage(p, 'Proposal')]);
  });

  it('regression: an import row whose phone is written as (202) 555-0100 adds a second Contact instead of matching the stored one', async () => {
    const p = await pipeline(h);
    const number = `+1202${2_000_000 + Math.floor(Math.random() * 7_999_999)}`;
    const c = await contact(h, { phone: number });
    const local = number.slice(2);
    const job = ok<{ contactsAdded: number }>(await start(`name,phone\nDeal,(${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6)}\n`, p, { name: 'name', phone: 'phone' }), 'importing');
    expect(job.contactsAdded).toBe(0);
    expect(await openOf(h, c.id, p.id)).toHaveLength(1);
  });

  it('regression: a row with a value too large for the column fails the whole import instead of being rejected', async () => {
    const p = await pipeline(h);
    const outcome = await start(`name,email,value\nHuge,${fresh('huge').replace(/ /g, '-')}@example.com,1e20\nFine,${fresh('fine').replace(/ /g, '-')}@example.com,10\n`, p, { name: 'name', email: 'email', value: 'value' });
    expect(ok<{ added: number }>(outcome, 'the import').added).toBe(1);
  });

  it("regression: Kim's import fails as a whole when one row's Contact, hers, has an open Opportunity she may not see", async () => {
    const p = await pipeline(h);
    const kimId = userId(h, 'Kim');
    const c = await contact(h, { ownerId: kimId });
    await opportunity(h, p, { contactId: c.id });
    const fine = await contact(h, { ownerId: kimId });
    await asAssigned(h, 'Kim', async () => {
      const outcome = await kim().call('opportunities.import.start', {
        fileName: 'deals.csv',
        contentBase64: b64(`name,email,ownerEmail\nHers,${c.email},${h.world.user('Kim').email}\nFine,${fine.email},${h.world.user('Kim').email}\n`),
        pipelineId: p.id,
        mapping: { name: 'name', email: 'email', ownerEmail: 'ownerEmail' },
      });
      expect(code(outcome), said(outcome)).toBe('ok');
    });
  });

  it('a whole import is one entry and one undo takes back its Opportunities and the Contacts it added', async () => {
    const p = await pipeline(h);
    const a = `${fresh('imp').replace(/ /g, '-')}@example.com`;
    const b = `${fresh('imp').replace(/ /g, '-')}@example.com`;
    const job = ok<{ id: string; added: number; contactsAdded: number }>(await start(`name,email,stage,value\nA,${a},Proposal,10\nB,${b},Nope,5\n`, p, { name: 'name', email: 'email', stage: 'stage', value: 'value' }), 'importing');
    expect([job.added, job.contactsAdded]).toEqual([1, 1]);
    const entry = await newestEntry(h, 'opportunities.import.start');
    ok(await undo(owner(), entry), 'undoing the import');
    const left = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities o JOIN records r ON r.id = o.id WHERE o.pipeline_id = $1 AND r.deleted_at IS NULL', [p.id]);
    expect(Number(left.rows[0]?.n)).toBe(0);
    expect(code(await rest(h, 'Sam').call('opportunities.import.get', { id: job.id }))).toBe('not_found');
  });
});

describe('Task waits', () => {
  it('a Task waiting on an open Task can be completed, and its wait stays', async () => {
    await waitsHold(h);
  });

  it('a circular wait is refused, three deep', async () => {
    const [a, b, c] = [await task(h), await task(h), await task(h)];
    ok(await owner().call('tasks.dependencies.add', { taskId: a.id, waitsOnId: b.id }), 'a on b');
    ok(await owner().call('tasks.dependencies.add', { taskId: b.id, waitsOnId: c.id }), 'b on c');
    expect(code(await owner().call('tasks.dependencies.add', { taskId: c.id, waitsOnId: a.id }))).toBe('invalid_input');
    expect(code(await owner().call('tasks.dependencies.add', { taskId: a.id, waitsOnId: a.id }))).toBe('invalid_input');
  });

  it('regression: two waits added at once, a on b and b on a, make a circle neither Task can leave', async () => {
    let circles = 0;
    for (let i = 0; i < 8; i++) {
      const [a, b] = [await task(h), await task(h)];
      await Promise.all([owner().call('tasks.dependencies.add', { taskId: a.id, waitsOnId: b.id }), owner().call('tasks.dependencies.add', { taskId: b.id, waitsOnId: a.id })]);
      const [x, y] = [await getTask(h, a.id), await getTask(h, b.id)];
      if (x.waitsOn.includes(b.id) && y.waitsOn.includes(a.id)) circles++;
    }
    expect(circles).toBe(0);
  });

  it('regression: tasks.update to a done status completes a Task that waits on an open Task', async () => {
    const [first, second] = [await task(h), await task(h)];
    ok(await owner().call('tasks.dependencies.add', { taskId: second.id, waitsOnId: first.id }), 'second waits on first');
    const statuses = ok<{ statuses: { id: string; done: boolean }[] }>(await owner().call('tasks.statuses.get', {}), 'the statuses');
    const done = statuses.statuses.find((s) => s.done)?.id;
    const outcome = await owner().call('tasks.update', { id: second.id, statusId: done });
    expect(code(outcome), said(outcome)).toBe('ok');
    expect((await getTask(h, second.id)).done).toBe(true);
  });

  it('regression: completing a parent with completeSubtasks completes a subtask that waits on an open Task', async () => {
    const blocker = await task(h);
    const parent = await task(h);
    const sub = await task(h, { parentId: parent.id });
    ok(await owner().call('tasks.dependencies.add', { taskId: sub.id, waitsOnId: blocker.id }), 'the subtask waits on the blocker');
    await owner().call('tasks.complete', { id: parent.id, completeSubtasks: true });
    expect((await getTask(h, sub.id)).done).toBe(true);
  });

  it("regression: refusing Kim's completion names the title of a waited-on Task she may not see", async () => {
    const kimId = userId(h, 'Kim');
    const hidden = await task(h, { title: fresh('Hidden blocker') });
    const mine = await task(h, { assigneeIds: [kimId] });
    ok(await owner().call('tasks.dependencies.add', { taskId: mine.id, waitsOnId: hidden.id }), 'her Task waits on a hidden one');
    await asAssigned(h, 'Kim', async () => {
      const refused = await kim().call('tasks.complete', { id: mine.id });
      expect(code(refused)).toBe('ok');
      expect(said(refused)).not.toContain(hidden.title);
    });
  });
});

describe('subtasks, Projects and folders', () => {
  it('regression: a subtask can be added in another Project than its parent\'s', async () => {
    const [one, two] = [await project(h), await project(h)];
    const parent = await task(h, { projectId: one.id });
    const sub = await owner().call('tasks.create', { title: 'Sub', parentId: parent.id, projectId: two.id });
    expect(sub.ok && (sub.data as TaskOut).projectId !== one.id, said(sub)).toBe(false);
  });

  it('regression: restoring a Task whose Project is in the trash brings it back into the trashed Project', async () => {
    const pr = await project(h);
    const t = await task(h, { projectId: pr.id });
    ok(await owner().call('tasks.delete', { id: t.id }), 'deleting the Task');
    ok(await owner().call('projects.delete', { id: pr.id }), 'deleting the Project');
    const restored = await owner().call('tasks.restore', { id: t.id });
    expect(code(restored), said(restored)).toBe('invalid_input');
  });

  it("regression: undoing a Project's creation, after a Task was added to it, leaves the Task live in a deleted Project", async () => {
    const pr = await project(h);
    const t = await task(h, { projectId: pr.id });
    await undo(owner(), await entryAbout(h, 'projects.create', pr.id));
    const both = await h.pools.admin.query<{ id: string; deleted_at: Date | null }>('SELECT id, deleted_at FROM records WHERE id = ANY ($1::uuid[])', [[pr.id, t.id]]);
    const projectGone = both.rows.find((r) => r.id === pr.id)?.deleted_at !== null;
    const taskGone = both.rows.find((r) => r.id === t.id)?.deleted_at !== null;
    expect(!projectGone || taskGone).toBe(true);
  });

  it('a folder cannot go inside itself or a folder inside it; deleting one moves its Projects and folders up, and undo puts them back', async () => {
    const top = await folder(h);
    const mid = await folder(h, { parentId: top.id });
    const pr = await project(h, { folderId: mid.id });
    expect(code(await owner().call('projects.folders.update', { id: top.id, parentId: mid.id }))).toBe('invalid_input');
    expect(code(await owner().call('projects.folders.update', { id: top.id, parentId: top.id }))).toBe('invalid_input');
    const deleted = ok<{ movedProjectIds: string[] }>(await owner().call('projects.folders.delete', { id: mid.id }), 'deleting the middle folder');
    expect(deleted.movedProjectIds).toEqual([pr.id]);
    expect(ok<ProjectOut>(await owner().call('projects.get', { id: pr.id }), 'reading').folderId).toBe(top.id);
    ok(await undo(owner(), await newestEntry(h, 'projects.folders.delete')), 'undoing the delete');
    expect(ok<ProjectOut>(await owner().call('projects.get', { id: pr.id }), 'reading').folderId).toBe(mid.id);
  });

  it('regression: two folder moves at once, a into b and b into a, make a circle of folders', async () => {
    let circles = 0;
    for (let i = 0; i < 8; i++) {
      const [a, b] = [await folder(h), await folder(h)];
      await Promise.all([owner().call('projects.folders.update', { id: a.id, parentId: b.id }), owner().call('projects.folders.update', { id: b.id, parentId: a.id })]);
      const { rows } = await h.pools.admin.query<{ id: string; parent_id: string | null }>('SELECT id, parent_id FROM project_folders WHERE id = ANY ($1::uuid[])', [[a.id, b.id]]);
      if (rows.every((r) => r.parent_id !== null)) circles++;
    }
    expect(circles).toBe(0);
  });

  it("regression: undoing a folder's creation, after a Project was moved into it, leaves the Project in a deleted folder", async () => {
    const f = await folder(h);
    const pr = await project(h);
    ok(await owner().call('projects.move', { id: pr.id, folderId: f.id }), 'moving the Project in');
    await undo(owner(), await entryAbout(h, 'projects.folders.create', f.id));
    const { rows } = await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM project_folders WHERE id = $1', [f.id]);
    const folderGone = rows[0]?.deleted_at !== null;
    expect(!folderGone || ok<ProjectOut>(await owner().call('projects.get', { id: pr.id }), 'reading').folderId !== f.id).toBe(true);
  });

  it('regression: a bulk delete of a Task through records.bulk.start leaves its subtasks live, though a Task goes to the trash with its subtasks', async () => {
    const parent = await task(h);
    const sub = await task(h, { parentId: parent.id });
    ok(await owner().call('records.bulk.start', { kind: 'task', selection: { ids: [parent.id] }, action: { type: 'delete' } }), 'bulk deleting the parent');
    await drain(h);
    const { rows } = await h.pools.admin.query<{ id: string; deleted_at: Date | null }>('SELECT id, deleted_at FROM records WHERE id = ANY ($1::uuid[])', [[parent.id, sub.id]]);
    expect(rows.find((r) => r.id === parent.id)?.deleted_at).not.toBeNull();
    expect(rows.find((r) => r.id === sub.id)?.deleted_at).not.toBeNull();
  });

  it('a private Project and its Tasks are missing to a User who is not in it', async () => {
    await privateProjectHidden(h);
  });

  it('regression: activity-log.list shows Sam the title of a Task of a private Project he is not in', async () => {
    const pr = await project(h, { private: true });
    const t = await task(h, { projectId: pr.id, title: fresh('Private task') });
    const log = await sam().call('activity-log.list', { recordId: t.id, limit: 200 });
    expect(code(log), said(log)).toBe('not_found');
  });

  it('regression: records.tags.add lets Sam tag a Task of a private Project he is not in', async () => {
    const pr = await project(h, { private: true });
    const t = await task(h, { projectId: pr.id });
    const tagged = await sam().call('records.tags.add', { recordId: t.id, tags: ['sam-was-here'] });
    expect(code(tagged), said(tagged)).toBe('not_found');
  });

  it("regression: Sam undoes the Owner's change to the Task statuses, though he may not manage settings", async () => {
    const now = ok<{ statuses: { id: string; name: string; done: boolean }[] }>(await owner().call('tasks.statuses.get', {}), 'the statuses');
    const kept = now.statuses.map((x) => ({ id: x.id, name: x.name, done: x.done }));
    ok(await owner().call('tasks.statuses.update', { statuses: [...kept, { name: fresh('Review'), done: false }] }), 'the Owner adding a status');
    const outcome = await undo(sam(), await newestEntry(h, 'tasks.statuses.update'));
    expect(code(outcome), said(outcome)).toBe('forbidden');
  });

  it('regression: a Project made from a template loses a wait on a Task created after the waiting one', async () => {
    const pr = await project(h, { startOn: '2027-01-04' });
    const early = await task(h, { projectId: pr.id, title: 'Early' });
    const later = await task(h, { projectId: pr.id, title: 'Later' });
    ok(await owner().call('tasks.dependencies.add', { taskId: early.id, waitsOnId: later.id }), 'the early Task waits on the later one');
    const tpl = ok<{ id: string; tasks: { title: string; waitsOn: number[] }[] }>(await owner().call('projects.templates.create', { projectId: pr.id, name: fresh('Tpl') }), 'saving the template');
    expect(tpl.tasks.find((t) => t.title === 'Early')?.waitsOn).toEqual([1]);
    const made = ok<{ tasks: TaskOut[] }>(await owner().call('projects.create-from-template', { templateId: tpl.id, startOn: '2027-02-01' }), 'making from it');
    const madeEarly = made.tasks.find((t) => t.title === 'Early');
    const madeLater = made.tasks.find((t) => t.title === 'Later');
    expect(madeEarly?.waitsOn).toEqual([madeLater?.id]);
  });
});

describe('repeating Task series', () => {
  const series = (recurrence: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    owner().call('tasks.recurrences.create', { title: fresh('Repeat'), recurrence, ...extra });
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

  it('regression: a daily series that started more than two years ago has no next time', async () => {
    const made = ok<{ nextAt: string | null; active: boolean }>(await series({ rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: day(-900) }), 'an old daily series');
    expect(made.active).toBe(true);
    expect(made.nextAt).not.toBeNull();
  });

  it('regression: on the day clocks go forward, a 03:30 New York series is due an hour late', async () => {
    const made = ok<{ nextAt: string | null }>(await series({ rule: 'FREQ=DAILY', timeZone: 'America/New_York', startsOn: '2027-03-14', startsAt: '03:30' }), 'a series starting that day');
    expect(made.nextAt).toBe('2027-03-14T07:30:00.000Z');
  });

  it('a 09:00 London series keeps 09:00 local across the clock change', async () => {
    const made = ok<{ nextAt: string | null }>(await series({ rule: 'FREQ=DAILY', timeZone: 'Europe/London', startsOn: '2027-03-28', startsAt: '09:00' }), 'a series in summer time');
    expect(made.nextAt).toBe('2027-03-28T08:00:00.000Z');
  });

  it('regression: a daily series with COUNT=3 that started ten days ago still has a next time', async () => {
    const made = ok<{ nextAt: string | null }>(await series({ rule: 'FREQ=DAILY;COUNT=3', timeZone: 'UTC', startsOn: day(-10) }), 'a finished series');
    expect(made.nextAt).toBeNull();
  });

  it('regression: a series every two weeks is due next week', async () => {
    const made = ok<{ nextAt: string | null }>(await series({ rule: 'FREQ=WEEKLY;INTERVAL=2', timeZone: 'UTC', startsOn: day(-14), startsAt: '00:00' }), 'a fortnightly series');
    expect(made.nextAt?.slice(0, 10)).toBe(day(14));
  });

  it("regression: Sam changes a series of a private Project he is not in, found through the Activity log", async () => {
    const pr = await project(h, { private: true });
    const s = ok<{ id: string }>(await series({ rule: 'FREQ=DAILY', timeZone: 'UTC', startsOn: day(1) }, { projectId: pr.id }), 'a series in the private Project');
    const changed = await sam().call('tasks.recurrences.update', { id: s.id, active: false });
    expect(code(changed), said(changed)).toBe('not_found');
  });
});

interface StageSum {
  stageId: string;
  count: number;
  total: { amountMicros: number; currency: string };
}
interface Board {
  opportunities: (OpportunityOut & { expectedCloseDate: string | null })[];
  count: number;
  stages: StageSum[];
}
interface Figure {
  amountMicros: number;
}
interface Forecast {
  months: { month: string; open: Figure; weighted: Figure; won: Figure }[];
  undated: { open: Figure; weighted: Figure; opportunityIds: string[] };
}
interface StoredRow {
  id: string;
  pipeline_id: string;
  stage_id: string;
  status: string;
  lost_reason: string | null;
  amount_micros: string;
  closed_on: string | null;
  owner_id: string | null;
  deleted: boolean;
}

const boardOf = async (d: Driver, pipelineId: string) => ok<Board>(await d.call('opportunities.list', { pipelineId, limit: 500 }), 'reading the board');
const forecastOf = async (d: Driver, pipelineId: string) => ok<Forecast>(await d.call('opportunities.forecast', { pipelineId }), 'reading the forecast');
const wonIn = (f: Forecast, month: string) => f.months.find((m) => m.month === month)?.won.amountMicros ?? 0;
const stageTotal = (b: Board, stageId: string) => b.stages.find((s) => s.stageId === stageId);
const entryIdOf = (outcome: Outcome) => ok<{ entryId: string }>(outcome, 'undoing').entryId;

async function rowsOf(ids: readonly string[]): Promise<Map<string, StoredRow>> {
  const { rows } = await h.pools.admin.query<StoredRow>(
    `SELECT o.id, o.pipeline_id, o.stage_id, o.status, o.lost_reason, o.amount_micros::text AS amount_micros, to_char(o.closed_on, 'YYYY-MM-DD') AS closed_on,
            s.owner_id, r.deleted_at IS NOT NULL AS deleted
     FROM opportunities o JOIN records r ON r.sub_account_id = o.sub_account_id AND r.id = o.id
     LEFT JOIN record_state s ON s.sub_account_id = o.sub_account_id AND s.record_id = o.id
     WHERE o.id = ANY ($1::uuid[])`,
    [[...ids]],
  );
  return new Map(rows.map((r) => [r.id, r]));
}

async function rowOf(id: string): Promise<StoredRow> {
  const row = (await rowsOf([id])).get(id);
  if (!row) throw new Error(`no Opportunity ${id}`);
  return row;
}

async function pipelineDeleted(id: string): Promise<boolean> {
  const { rows } = await h.pools.admin.query<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pipelines WHERE id = $1', [id]);
  return rows[0]?.deleted === true;
}

async function stageIdsOf(id: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ stages: { id: string }[] }>('SELECT stages FROM pipelines WHERE id = $1', [id]);
  return (rows[0]?.stages ?? []).map((s) => s.id);
}

async function wonEvents(entryId: string): Promise<{ recordId: string | null; after: { amountMicros: number; pipelineId: string } | null }[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string | null; data: { after?: { amountMicros: number; pipelineId: string } | null } | null }>(
    "SELECT record_id, data FROM outbox_events WHERE activity_id = $1 AND kind = 'business' AND event_type = 'opportunities.won-revenue' ORDER BY seq",
    [entryId],
  );
  return rows.map((r) => ({ recordId: r.record_id, after: r.data?.after ?? null }));
}

async function opportunityLines(entryId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string }>("SELECT record_id FROM activity_log_lines WHERE entry_id = $1 AND record_kind = 'opportunity' ORDER BY line", [entryId]);
  return rows.map((r) => r.record_id);
}

async function bulk(d: Driver, ids: readonly string[], action: Record<string, unknown>): Promise<{ started: Outcome; job: JobResult | null }> {
  const started = await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids }, action });
  await drain(h);
  return { started, job: started.ok ? await job(d, (started.data as { id: string }).id) : null };
}

const resultOf = (j: JobResult | null, id: string) => j?.results?.find((r) => r.recordId === id);

async function weighted(stages: [string, number][]): Promise<PipelineOut> {
  return ok<PipelineOut>(await owner().call('pipelines.create', { name: fresh('Forecast'), stages: stages.map(([name, probability]) => ({ name, probability })) }), 'making a weighted pipeline');
}

async function won(id: string, closedOn?: string): Promise<OpportunityOut> {
  return ok<OpportunityOut>(await owner().call('opportunities.status.set', { id, status: 'won', ...(closedOn ? { closedOn } : {}) }), 'winning');
}

async function lost(id: string): Promise<void> {
  ok(await owner().call('opportunities.status.set', { id, status: 'lost', lostReason: 'Price' }), 'losing');
}

async function wonRevenueOn(d: Driver, day: string): Promise<number> {
  const to = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString();
  const result = ok<{ total: { value: number | null } }>(
    await d.call('metrics.query', { metric: 'opportunities.won-revenue', period: { from: `${day}T00:00:00Z`, to }, timeZone: 'UTC' }),
    `reading won revenue on ${day}`,
  );
  return result.total.value ?? 0;
}

async function wonFactKept(opportunityId: string, day: string): Promise<void> {
  const until = Date.now() + 15_000;
  for (;;) {
    const { rows } = await h.pools.admin.query("SELECT 1 FROM metric_facts WHERE id = $1 AND metric = 'won' AND on_date = $2::date AND NOT deleted", [opportunityId, day]);
    if (rows.length > 0) return;
    if (Date.now() > until) throw new Error(`the metrics consumer kept no won fact for ${opportunityId}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function wonRevenueSeen(day: string): Promise<{ owner: number; kim: number }> {
  return { owner: await wonRevenueOn(owner(), day), kim: await asAssigned(h, 'Kim', () => wonRevenueOn(kim(), day)) };
}

describe("another Sub-account's Opportunities through filters, bulk jobs, restores, forecasts and imports", () => {
  it('a User of Birch, the Owner working in Birch and the Owner of Juniper find, count, change, restore, forecast and import nothing of Acme', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const deal = await opportunity(h, p, { contactId: c.id, value: { amountMicros: 6_000_000 } });
    const trashed = await opportunity(h, p);
    ok(await owner().call('opportunities.delete', { id: trashed.id }), 'trashing one');
    const gonePipeline = await pipeline(h);
    ok(await owner().call('pipelines.delete', { id: gonePipeline.id }), 'deleting a pipeline');
    const acmeJob = ok<{ id: string }>(await owner().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action: { type: 'tags.add', tags: ['acme-only'] } }), 'an Acme job');
    await drain(h);
    const before = await rowOf(deal.id);
    const leaks: string[] = [];
    const drivers: [string, Driver][] = [
      ['Birch Admin', rest(h, 'Birch Admin', 'Birch')],
      ['the Owner in Birch', rest(h, OWNER, 'Birch')],
      ['the Owner of Juniper', rest(h, 'Owner of Juniper', 'Juniper')],
    ];
    for (const [who, d] of drivers) {
      for (const filter of [
        { field: 'linked.contact.email', op: 'is', value: c.email },
        { field: 'linked.contact.firstName', op: 'is', value: c.firstName },
        { field: 'contactId', op: 'is', value: c.id },
        { field: 'pipelineId', op: 'is', value: p.id },
      ]) {
        const listed = await d.call('opportunities.list', { filter });
        if (listed.ok && (listed.data as { count: number }).count > 0) leaks.push(`${who}: opportunities.list ${JSON.stringify(filter)} counted ${said(listed)}`);
        const previewed = await d.call('records.bulk.preview', { kind: 'opportunity', selection: { filter } });
        if (previewed.ok && (previewed.data as { count: number }).count > 0) leaks.push(`${who}: records.bulk.preview ${JSON.stringify(filter)} counted ${said(previewed)}`);
        const started = await d.call('records.bulk.start', { kind: 'opportunity', selection: { filter }, action: { type: 'update', field: 'status', value: { status: 'won' } } });
        await drain(h);
        if (started.ok && (started.data as { total: number }).total > 0) leaks.push(`${who}: records.bulk.start by ${JSON.stringify(filter)} took ${said(started)}`);
      }
      const byId = await d.call('records.bulk.preview', { kind: 'opportunity', selection: { ids: [deal.id] } });
      if (byId.ok && (byId.data as { count: number }).count > 0) leaks.push(`${who}: records.bulk.preview by id counted ${said(byId)}`);
      for (const action of [
        { type: 'update', field: 'status', value: { status: 'won' } },
        { type: 'update', field: 'stageId', value: stage(p, 'Proposal') },
        { type: 'delete' },
        { type: 'tags.add', tags: ['taken'] },
      ]) {
        const started = await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action });
        await drain(h);
        if (started.ok && (started.data as { total: number }).total > 0) leaks.push(`${who}: records.bulk.start ${action.type} took Acme's Opportunity: ${said(started)}`);
      }
      for (const [tool, input] of [
        ['records.bulk.get', { id: acmeJob.id, results: true }],
        ['opportunities.restore', { id: trashed.id }],
        ['pipelines.restore', { id: gonePipeline.id }],
        ['opportunities.forecast', { pipelineId: p.id }],
        ['opportunities.list', { pipelineId: p.id }],
        ['opportunities.import.start', { fileName: 'deals.csv', contentBase64: b64(`name,email\nTaken,${c.email ?? ''}\n`), pipelineId: p.id, mapping: { name: 'name', email: 'email' } }],
      ] as const) {
        const outcome = await d.call(tool, input);
        if (code(outcome) !== 'not_found') leaks.push(`${who}: ${tool} on Acme's object: ${said(outcome)}`);
      }
    }
    expect(leaks).toEqual([]);
    expect(await rowOf(deal.id)).toEqual(before);
    expect((await rowOf(trashed.id)).deleted).toBe(true);
    expect(await pipelineDeleted(gonePipeline.id)).toBe(true);
  });

  it("an import into Birch's own pipeline, naming an Acme Contact's email, adds a Contact in Birch and touches nothing of Acme", async () => {
    const acmePipeline = await pipeline(h);
    const c = await contact(h);
    const acmeDeal = await opportunity(h, acmePipeline, { contactId: c.id });
    const birchPipeline = await pipeline(h, ['New', 'Proposal'], 'Birch');
    const birch = rest(h, 'Birch Admin', 'Birch');
    const made = ok<{ added: number; contactsAdded: number; id: string }>(
      await birch.call('opportunities.import.start', { fileName: 'deals.csv', contentBase64: b64(`name,email\nBirch deal,${c.email ?? ''}\n`), pipelineId: birchPipeline.id, mapping: { name: 'name', email: 'email' } }),
      'importing into Birch',
    );
    expect({ added: made.added, contactsAdded: made.contactsAdded }).toEqual({ added: 1, contactsAdded: 1 });
    const results = ok<{ results: { contactId: string | null }[] }>(await birch.call('opportunities.import.get', { id: made.id, results: true }), 'reading the import');
    expect(results.results.map((r) => r.contactId)).not.toContain(c.id);
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities WHERE contact_id = $1', [c.id]);
    expect(Number(rows[0]?.n)).toBe(1);
    expect((await rowOf(acmeDeal.id)).deleted).toBe(false);
  });

  it("regression: an import's owner email naming a User who does not work in the Sub-account sets no owner on the matched open Opportunity", async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const deal = await opportunity(h, p, { contactId: c.id });
    const birchAdmin = h.world.user('Birch Admin');
    await owner().call('opportunities.import.start', {
      fileName: 'owners.csv',
      contentBase64: b64(`name,email,owner\nRenamed by import,${c.email ?? ''},${birchAdmin.email}\n`),
      pipelineId: p.id,
      mapping: { name: 'name', email: 'email', owner: 'ownerEmail' },
    });
    expect((await rowOf(deal.id)).owner_id).not.toBe(birchAdmin.id);
  });
});

describe('figures as the caller sees them: board totals, forecast, bulk preview and bulk jobs', () => {
  it('under "assigned to me only", Kim\'s board totals, forecast and bulk preview count only her Opportunity, and her bulk job changes only hers', async () => {
    const p = await weighted([
      ['New', 50],
      ['Proposal', 80],
    ]);
    const hers = await opportunity(h, p, { ownerId: userId(h, 'Kim'), value: { amountMicros: 3_000_000 } });
    const theirs = await opportunity(h, p, { value: { amountMicros: 7_000_000 } });
    const datedTheirs = await opportunity(h, p, { value: { amountMicros: 11_000_000 }, expectedCloseDate: '2031-02-14' });
    const ids = [hers.id, theirs.id, datedTheirs.id];
    const seen = await asAssigned(h, 'Kim', async () => {
      const board = await boardOf(kim(), p.id);
      const forecast = await forecastOf(kim(), p.id);
      const byFilter = ok<{ count: number }>(await kim().call('records.bulk.preview', { kind: 'opportunity', selection: { filter: { field: 'pipelineId', op: 'is', value: p.id } } }), 'previewing by filter');
      const byIds = ok<{ count: number }>(await kim().call('records.bulk.preview', { kind: 'opportunity', selection: { ids } }), 'previewing by id');
      const { job: j } = await bulk(kim(), ids, { type: 'update', field: 'status', value: { status: 'won' } });
      return {
        stage: stageTotal(board, stage(p, 'New')),
        boardCount: board.count,
        forecast: { undated: forecast.undated.open.amountMicros, weighted: forecast.undated.weighted.amountMicros, ids: forecast.undated.opportunityIds, months: forecast.months.length },
        preview: { byFilter: byFilter.count, byIds: byIds.count },
        jobDone: j?.done ?? null,
      };
    });
    expect(seen).toEqual({
      stage: { stageId: stage(p, 'New'), count: 1, total: { amountMicros: 3_000_000, currency: 'USD' } },
      boardCount: 1,
      forecast: { undated: 3_000_000, weighted: 1_500_000, ids: [hers.id], months: 0 },
      preview: { byFilter: 1, byIds: 1 },
      jobDone: 1,
    });
    const after = await rowsOf(ids);
    expect(ids.map((id) => after.get(id)?.status)).toEqual(['won', 'open', 'open']);
  });

  it("a filter on the linked Contact's email finds Kim's own Opportunity only when she may see its Contact", async () => {
    const p = await pipeline(h);
    const hidden = await contact(h);
    const hers = await contact(h, { ownerId: userId(h, 'Kim') });
    await opportunity(h, p, { contactId: hidden.id, ownerId: userId(h, 'Kim') });
    const onHers = await opportunity(h, p, { contactId: hers.id, ownerId: userId(h, 'Kim') });
    const found = await asAssigned(h, 'Kim', async () => {
      const ids = async (value: string | null) =>
        ok<{ opportunities: { id: string }[] }>(await kim().call('opportunities.list', { filter: { field: 'linked.contact.email', op: 'is', value } }), 'filtering by the linked email').opportunities.map((o) => o.id);
      return { hidden: await ids(hidden.email), hers: await ids(hers.email) };
    });
    expect(found).toEqual({ hidden: [], hers: [onHers.id] });
  });

  it("a pipeline limited to Kim: Sam's bulk preview counts and his bulk job changes only the Opportunity he owns there, and he cannot bulk-move into it", async () => {
    const p = await pipeline(h);
    const open = await pipeline(h);
    const c = await contact(h);
    const hidden = await opportunity(h, p, { contactId: c.id, value: { amountMicros: 7_000_000 } });
    const samOwns = await opportunity(h, p, { ownerId: userId(h, 'Sam'), value: { amountMicros: 3_000_000 } });
    const movable = await opportunity(h, open, { ownerId: userId(h, 'Sam') });
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting it to Kim');
    const byFilter = ok<{ count: number }>(await sam().call('records.bulk.preview', { kind: 'opportunity', selection: { filter: { field: 'pipelineId', op: 'is', value: p.id } } }), 'previewing by filter');
    const byIds = ok<{ count: number }>(await sam().call('records.bulk.preview', { kind: 'opportunity', selection: { ids: [hidden.id, samOwns.id] } }), 'previewing by id');
    const linked = ok<{ opportunities: { id: string }[] }>(await sam().call('opportunities.list', { filter: { field: 'linked.contact.email', op: 'is', value: c.email } }), 'filtering by the linked email');
    const { job: j } = await bulk(sam(), [hidden.id, samOwns.id], { type: 'update', field: 'status', value: { status: 'lost' } });
    const into = await bulk(sam(), [movable.id], { type: 'update', field: 'stageId', value: stage(p, 'Proposal') });
    expect({ byFilter: byFilter.count, byIds: byIds.count, linked: linked.opportunities.map((o) => o.id), jobDone: j?.done, into: code(into.started) }).toEqual({
      byFilter: 1,
      byIds: 1,
      linked: [],
      jobDone: 1,
      into: 'invalid_input',
    });
    const after = await rowsOf([hidden.id, samOwns.id, movable.id]);
    expect([after.get(hidden.id)?.status, after.get(samOwns.id)?.status, after.get(movable.id)?.pipeline_id]).toEqual(['open', 'lost', open.id]);
  });
});

describe('a Role without edit or delete in Opportunities', () => {
  it('may view but is refused a bulk stage move, a bulk status change and a bulk delete, and nothing changes', async () => {
    const p = await pipeline(h);
    const ids = [(await opportunity(h, p)).id, (await opportunity(h, p)).id];
    const before = await rowsOf(ids);
    const refused = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view'] } }, async () => ({
      read: code(await sam().call('opportunities.get', { id: ids[0] })),
      stage: code((await bulk(sam(), ids, { type: 'update', field: 'stageId', value: stage(p, 'Proposal') })).started),
      status: code((await bulk(sam(), ids, { type: 'update', field: 'status', value: { status: 'lost', lostReason: 'Price' } })).started),
      remove: code((await bulk(sam(), ids, { type: 'delete' })).started),
    }));
    expect(refused).toEqual({ read: 'ok', stage: 'forbidden', status: 'forbidden', remove: 'forbidden' });
    expect(await rowsOf(ids)).toEqual(before);
  });

  it('with edit but no delete, moves in bulk and is refused a bulk delete, and nothing goes to the trash', async () => {
    const p = await pipeline(h);
    const ids = [(await opportunity(h, p)).id, (await opportunity(h, p)).id];
    const outcome = await asRole(h, 'Sam', { rights: { contacts: STAFF_ACTIONS, opportunities: ['view', 'create', 'edit'] } }, async () => ({
      moved: (await bulk(sam(), ids, { type: 'update', field: 'stageId', value: stage(p, 'Proposal') })).job?.done ?? null,
      remove: code((await bulk(sam(), ids, { type: 'delete' })).started),
    }));
    expect(outcome).toEqual({ moved: 2, remove: 'forbidden' });
    const after = await rowsOf(ids);
    expect(ids.map((id) => after.get(id)?.deleted)).toEqual([false, false]);
  });

  it('regression: with every right in Opportunities and only view in Contacts, moves Opportunities in bulk as it may move each one', async () => {
    const p = await pipeline(h);
    const ids = [(await opportunity(h, p)).id, (await opportunity(h, p)).id];
    const moved = await asRole(h, 'Sam', { rights: { contacts: ['view'], opportunities: STAFF_ACTIONS } }, async () => {
      ok(await sam().call('opportunities.move', { id: ids[0], stageId: stage(p, 'Won') }), 'Sam moving one by itself');
      const started = await sam().call('opportunities.bulk.start', { selection: { ids }, action: { type: 'update', field: 'stageId', value: stage(p, 'Proposal') } });
      await drain(h);
      const read = started.ok ? await sam().call('opportunities.bulk.get', { id: (started.data as { id: string }).id }) : started;
      return { started: code(started), done: read.ok ? (read.data as { done: number }).done : said(read) };
    });
    const after = await rowsOf(ids);
    expect({ ...moved, stages: ids.map((id) => after.get(id)?.stage_id) }).toEqual({ started: 'ok', done: 2, stages: [stage(p, 'Proposal'), stage(p, 'Proposal')] });
  });
});

describe('bulk stage and status jobs on Opportunities', () => {
  it('moves 25 Opportunities to a stage, then closes them as lost with a reason; each job is one entry that one undo takes back', async () => {
    const p = await pipeline(h);
    const ids: string[] = [];
    for (let i = 0; i < 25; i++) ids.push((await opportunity(h, p, { value: { amountMicros: (i + 1) * 1_000_000 } })).id);
    const moved = await bulk(owner(), ids, { type: 'update', field: 'stageId', value: stage(p, 'Proposal') });
    expect({ done: moved.job?.done, failed: moved.job?.failed }).toEqual({ done: 25, failed: 0 });
    expect(new Set([...(await rowsOf(ids)).values()].map((r) => r.stage_id))).toEqual(new Set([stage(p, 'Proposal')]));
    const moveEntry = await entryAbout(h, 'records.bulk.start', ids[0] ?? '');
    expect(new Set(await opportunityLines(moveEntry))).toEqual(new Set(ids));
    const undoneMove = ok<{ conflicts: unknown[] }>(await undo(owner(), moveEntry), 'undoing the move');
    expect(undoneMove.conflicts).toEqual([]);
    expect(new Set([...(await rowsOf(ids)).values()].map((r) => r.stage_id))).toEqual(new Set([stage(p, 'New')]));

    const closed = await bulk(owner(), ids, { type: 'update', field: 'status', value: { status: 'lost', lostReason: 'price' } });
    expect({ done: closed.job?.done, failed: closed.job?.failed }).toEqual({ done: 25, failed: 0 });
    const lostRows = [...(await rowsOf(ids)).values()];
    expect(new Set(lostRows.map((r) => `${r.status}:${String(r.lost_reason)}:${r.closed_on === null ? 'open' : 'closed'}`))).toEqual(new Set(['lost:Price:closed']));
    const closeEntry = await entryAbout(h, 'records.bulk.start', ids[0] ?? '');
    expect(closeEntry).not.toBe(moveEntry);
    ok(await undo(owner(), closeEntry), 'undoing the close');
    const reopened = [...(await rowsOf(ids)).values()];
    expect(new Set(reopened.map((r) => `${r.status}:${String(r.lost_reason)}:${String(r.closed_on)}`))).toEqual(new Set(['open:null:null']));
  });

  it('a lost reason not in the list, a status that is none, or a stage of another Sub-account is refused before the job starts, and nothing changes', async () => {
    const p = await pipeline(h);
    const birch = await pipeline(h, ['New', 'Proposal'], 'Birch');
    const ids = [(await opportunity(h, p)).id, (await opportunity(h, p)).id];
    const before = await rowsOf(ids);
    const codes: string[] = [];
    for (const action of [
      { type: 'update', field: 'status', value: { status: 'lost', lostReason: fresh('Aliens') } },
      { type: 'update', field: 'status', value: { status: 'closed' } },
      { type: 'update', field: 'status', value: 'closed' },
      { type: 'update', field: 'stageId', value: stage(birch, 'Proposal') },
      { type: 'update', field: 'pipelineId', value: birch.id },
    ]) {
      codes.push(code((await bulk(owner(), ids, action)).started));
    }
    expect(codes).toEqual(['invalid_input', 'invalid_input', 'invalid_input', 'invalid_input', 'invalid_input']);
    expect(await rowsOf(ids)).toEqual(before);
    const plain = await bulk(owner(), ids, { type: 'update', field: 'status', value: 'won' });
    expect({ started: code(plain.started), done: plain.job?.done }).toEqual({ started: 'ok', done: 2 });
    const after = await rowsOf(ids);
    expect(ids.map((id) => after.get(id)?.status)).toEqual(['won', 'won']);
  });

  it('one open Opportunity per Contact holds inside a bulk reopening: the one that would break it fails, saying why, and the rest go on', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const a = await opportunity(h, p, { contactId: c.id });
    await lost(a.id);
    const b = await opportunity(h, p, { contactId: c.id });
    await lost(b.id);
    const other = await opportunity(h, p);
    await lost(other.id);
    const { job: j } = await bulk(owner(), [a.id, b.id, other.id], { type: 'update', field: 'status', value: { status: 'open' } });
    expect({ done: j?.done, failed: j?.failed }).toEqual({ done: 2, failed: 1 });
    const failed = [resultOf(j, a.id), resultOf(j, b.id)].find((r) => r?.outcome === 'failed');
    expect(failed?.reason).toMatch(/already has an open Opportunity/);
    expect(resultOf(j, other.id)?.outcome).toBe('done');
    expect(await openOf(h, c.id, p.id)).toHaveLength(1);
  });

  it('a bulk move into a pipeline where the Contact has an open Opportunity fails that one, saying why, and moves the rest', async () => {
    const p = await pipeline(h);
    const q = await pipeline(h);
    const c = await contact(h);
    await opportunity(h, q, { contactId: c.id });
    const y = await opportunity(h, p, { contactId: c.id });
    const z = await opportunity(h, p);
    const { job: j } = await bulk(owner(), [y.id, z.id], { type: 'update', field: 'stageId', value: stage(q, 'Proposal') });
    expect([resultOf(j, y.id)?.outcome, resultOf(j, z.id)?.outcome]).toEqual(['failed', 'done']);
    expect(resultOf(j, y.id)?.reason).toMatch(/already has an open Opportunity/);
    const after = await rowsOf([y.id, z.id]);
    expect([after.get(y.id)?.pipeline_id, after.get(z.id)?.stage_id]).toEqual([p.id, stage(q, 'Proposal')]);
    expect(await openOf(h, c.id, q.id)).toHaveLength(1);
  });

  it('undoing a bulk loss, after the Contact got a new open Opportunity, is refused whole and changes nothing', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const a = await opportunity(h, p, { contactId: c.id });
    const e = await opportunity(h, p);
    await bulk(owner(), [a.id, e.id], { type: 'update', field: 'status', value: { status: 'lost', lostReason: 'Timing' } });
    const entry = await entryAbout(h, 'records.bulk.start', a.id);
    await opportunity(h, p, { contactId: c.id });
    const undone = await undo(owner(), entry);
    expect(code(undone), said(undone)).toBe('invalid_input');
    const after = await rowsOf([a.id, e.id]);
    expect([after.get(a.id)?.status, after.get(e.id)?.status]).toEqual(['lost', 'lost']);
    expect(await openOf(h, c.id, p.id)).toHaveLength(1);
  });

  it('a bulk win raises won revenue for each Opportunity with its value, the forecast counts both, and one undo takes both away again', async () => {
    const p = await pipeline(h);
    const a = await opportunity(h, p, { value: { amountMicros: 5_000_000 } });
    const b = await opportunity(h, p, { value: { amountMicros: 7_000_000 } });
    const { job: j } = await bulk(owner(), [a.id, b.id], { type: 'update', field: 'status', value: { status: 'won' } });
    expect(j?.done).toBe(2);
    const month = (await rowOf(a.id)).closed_on?.slice(0, 7) ?? '';
    const entry = await entryAbout(h, 'records.bulk.start', a.id);
    const raised = await wonEvents(entry);
    expect(raised.map((e) => `${String(e.recordId)}:${String(e.after?.amountMicros)}`).sort()).toEqual([`${a.id}:5000000`, `${b.id}:7000000`].sort());
    expect(wonIn(await forecastOf(owner(), p.id), month)).toBe(12_000_000);
    const back = await wonEvents(entryIdOf(await undo(owner(), entry)));
    expect(back.map((e) => `${String(e.recordId)}:${JSON.stringify(e.after)}`).sort()).toEqual([`${a.id}:null`, `${b.id}:null`].sort());
    expect(wonIn(await forecastOf(owner(), p.id), month)).toBe(0);
    const after = await rowsOf([a.id, b.id]);
    expect([after.get(a.id)?.status, after.get(b.id)?.status]).toEqual(['open', 'open']);
  });

  it('regression: a bulk delete of a won Opportunity leaves won revenue counting it', async () => {
    const day = '2012-02-11';
    const p = await pipeline(h);
    const a = await opportunity(h, p, { ownerId: userId(h, 'Kim'), value: { amountMicros: 4_000_000 } });
    await won(a.id, day);
    await wonFactKept(a.id, day);
    const before = await wonRevenueSeen(day);
    await bulk(owner(), [a.id], { type: 'delete' });
    expect((await rowOf(a.id)).deleted).toBe(true);
    const trashed = await wonRevenueSeen(day);
    ok(await owner().call('opportunities.restore', { id: a.id }), 'restoring it');
    const back = await wonRevenueSeen(day);
    expect({ before, trashed, back }).toEqual({ before: { owner: 4_000_000, kim: 4_000_000 }, trashed: { owner: 0, kim: 0 }, back: { owner: 4_000_000, kim: 4_000_000 } });
  });
});

describe('money: values, other currencies, board totals and the forecast', () => {
  it('a value is taken as { amount } in dollars or { amountMicros }, and reads back exact', async () => {
    const p = await pipeline(h, ['New']);
    const values: [Record<string, unknown>, number][] = [
      [{ amount: 1234.56 }, 1_234_560_000],
      [{ amount: 7, currency: 'USD' }, 7_000_000],
      [{ amount: 0.000001 }, 1],
      [{ amountMicros: 42 }, 42],
      [{ amountMicros: 0 }, 0],
      [{ amountMicros: Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER],
    ];
    const read: number[] = [];
    for (const [value] of values) read.push((await opportunity(h, p, { value })).value.amountMicros);
    expect(read).toEqual(values.map(([, micros]) => micros));
    const edited = await opportunity(h, p, { value: { amountMicros: 9 } });
    const updated = ok<OpportunityOut>(await owner().call('opportunities.update', { id: edited.id, value: { amount: 250.75 } }), 'editing the value');
    expect(updated.value).toEqual({ amountMicros: 250_750_000, currency: 'USD' });
  });

  it('another currency, a negative value, fractional micros, more decimals than micros hold, or more than the largest exact number is refused, and nothing is added or changed', async () => {
    const p = await pipeline(h, ['New']);
    const c = await contact(h);
    const kept = await opportunity(h, p, { value: { amountMicros: 1_000_000 } });
    const bad: Record<string, unknown>[] = [
      { amount: 10, currency: 'EUR' },
      { amountMicros: 5, currency: 'GBP' },
      { amount: -1 },
      { amountMicros: -1 },
      { amountMicros: 1.5 },
      { amount: 0.0000001 },
      { amountMicros: 2 ** 53 },
      { amount: 1e13 },
      { amount: 5, currency: 'usd' },
    ];
    const codes: string[] = [];
    for (const value of bad) {
      codes.push(code(await owner().call('opportunities.create', { name: fresh('Money'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: c.id, value })));
      codes.push(code(await owner().call('opportunities.update', { id: kept.id, value })));
    }
    expect(codes).toEqual(bad.flatMap(() => ['invalid_input', 'invalid_input']));
    const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunities WHERE contact_id = $1', [c.id]);
    expect(Number(rows[0]?.n)).toBe(0);
    expect((await rowOf(kept.id)).amount_micros).toBe('1000000');
  });

  it('a bulk job cannot set the value, an Opportunity field it does not set, and the value stays', async () => {
    const p = await pipeline(h, ['New']);
    const deal = await opportunity(h, p, { value: { amountMicros: 2_000_000 } });
    await bulk(owner(), [deal.id], { type: 'update', field: 'value', value: { amountMicros: -5 } });
    expect((await rowOf(deal.id)).amount_micros).toBe('2000000');
  });

  it("the board's stage totals and the forecast equal the sums of the Opportunities the list shows, exactly", async () => {
    const p = await weighted([
      ['New', 10],
      ['Proposal', 50],
      ['Contract', 90],
    ]);
    const add = (stageName: string, amountMicros: number, extra: Record<string, unknown> = {}) => opportunity(h, p, { stageId: stage(p, stageName), value: { amountMicros }, ...extra });
    await add('New', 1_234_500, { expectedCloseDate: '2031-03-15' });
    await add('New', 333_333_300, { expectedCloseDate: '2031-03-02' });
    await add('Proposal', 9_999_999_999_900, { expectedCloseDate: '2031-04-30' });
    await add('Proposal', 100);
    await add('Contract', 7_777_700);
    const w = await add('Contract', 5_000_000, { expectedCloseDate: '2031-05-20' });
    await won(w.id, '2031-05-10');
    const l = await add('New', 2_000_000, { expectedCloseDate: '2031-03-20' });
    await lost(l.id);
    const t = await add('New', 4_000_000, { expectedCloseDate: '2031-03-01' });
    ok(await owner().call('opportunities.delete', { id: t.id }), 'trashing one');

    const board = await boardOf(owner(), p.id);
    expect(board.opportunities.map((o) => o.id)).not.toContain(t.id);
    expect(board.count).toBe(board.opportunities.length);
    const byStage = new Map<string, { count: number; total: bigint }>();
    for (const o of board.opportunities) {
      const s = byStage.get(o.stageId) ?? { count: 0, total: 0n };
      byStage.set(o.stageId, { count: s.count + 1, total: s.total + BigInt(o.value.amountMicros) });
    }
    expect(board.stages.map((s) => ({ stageId: s.stageId, count: s.count, total: s.total.amountMicros }))).toEqual(
      p.stages.map((s) => ({ stageId: s.id, count: byStage.get(s.id)?.count ?? 0, total: Number(byStage.get(s.id)?.total ?? 0n) })),
    );

    const probability = new Map(p.stages.map((s) => [s.id, BigInt(s.probability ?? 0)]));
    const months = new Map<string, { open: bigint; weighted: bigint; won: bigint }>();
    const monthOf = (m: string) => {
      let v = months.get(m);
      if (!v) months.set(m, (v = { open: 0n, weighted: 0n, won: 0n }));
      return v;
    };
    let undatedOpen = 0n;
    let undatedWeighted = 0n;
    const undatedIds: string[] = [];
    for (const o of board.opportunities) {
      const amount = BigInt(o.value.amountMicros);
      const part = (amount * (probability.get(o.stageId) ?? 0n)) / 100n;
      if (o.status === 'open' && o.expectedCloseDate === null) {
        undatedOpen += amount;
        undatedWeighted += part;
        undatedIds.push(o.id);
      } else if (o.status === 'open' && o.expectedCloseDate !== null) {
        const m = monthOf(o.expectedCloseDate.slice(0, 7));
        m.open += amount;
        m.weighted += part;
      } else if (o.status === 'won' && o.closedOn !== null) monthOf(o.closedOn.slice(0, 7)).won += amount;
    }
    const forecast = await forecastOf(owner(), p.id);
    expect(forecast.months.map((m) => ({ month: m.month, open: m.open.amountMicros, weighted: m.weighted.amountMicros, won: m.won.amountMicros }))).toEqual(
      [...months.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, v]) => ({ month, open: Number(v.open), weighted: Number(v.weighted), won: Number(v.won) })),
    );
    expect({ open: forecast.undated.open.amountMicros, weighted: forecast.undated.weighted.amountMicros, ids: [...forecast.undated.opportunityIds].sort() }).toEqual({
      open: Number(undatedOpen),
      weighted: Number(undatedWeighted),
      ids: [...undatedIds].sort(),
    });
  });

  it("a board stage's total past 2^53 is the nearest number to the exact sum, as the total's shape promises", async () => {
    const p = await pipeline(h, ['New']);
    for (const amountMicros of [Number.MAX_SAFE_INTEGER, 1, 1, 1, 1]) await opportunity(h, p, { value: { amountMicros } });
    const board = await boardOf(owner(), p.id);
    expect(stageTotal(board, stage(p, 'New'))?.total.amountMicros).toBe(Number(BigInt(Number.MAX_SAFE_INTEGER) + 4n));
  });

  it("regression: the forecast's open total past 2^53 equals the board's total for the same Opportunities", async () => {
    const p = await pipeline(h, ['New']);
    for (const amountMicros of [Number.MAX_SAFE_INTEGER, 1, 1, 1, 1]) await opportunity(h, p, { value: { amountMicros } });
    const board = await boardOf(owner(), p.id);
    const forecast = await forecastOf(owner(), p.id);
    expect(forecast.undated.open.amountMicros).toBe(stageTotal(board, stage(p, 'New'))?.total.amountMicros);
  });

  it('reopening a won Opportunity takes it out of won revenue and the forecast, and so does losing it', async () => {
    const p = await pipeline(h);
    const a = await opportunity(h, p, { value: { amountMicros: 9_000_000 } });
    await won(a.id, '2031-07-04');
    expect(wonIn(await forecastOf(owner(), p.id), '2031-07')).toBe(9_000_000);
    ok(await owner().call('opportunities.status.set', { id: a.id, status: 'open' }), 'reopening');
    expect(wonIn(await forecastOf(owner(), p.id), '2031-07')).toBe(0);
    expect((await wonEvents(await entryAbout(h, 'opportunities.status.set', a.id))).map((e) => e.after)).toEqual([null]);
    await won(a.id, '2031-07-04');
    await lost(a.id);
    expect(wonIn(await forecastOf(owner(), p.id), '2031-07')).toBe(0);
    expect((await wonEvents(await entryAbout(h, 'opportunities.status.set', a.id))).map((e) => e.after)).toEqual([null]);
  });

  it('moving a won Opportunity to another pipeline keeps it won and moves its won value with it', async () => {
    const p = await pipeline(h);
    const q = await pipeline(h);
    const a = await opportunity(h, p, { value: { amountMicros: 4_000_000 } });
    await won(a.id, '2031-08-08');
    const movedTo = ok<OpportunityOut>(await owner().call('opportunities.move', { id: a.id, pipelineId: q.id }), 'moving it');
    expect({ status: movedTo.status, closedOn: movedTo.closedOn, value: movedTo.value.amountMicros }).toEqual({ status: 'won', closedOn: '2031-08-08', value: 4_000_000 });
    expect([wonIn(await forecastOf(owner(), p.id), '2031-08'), wonIn(await forecastOf(owner(), q.id), '2031-08')]).toEqual([0, 4_000_000]);
    const raised = await wonEvents(await entryAbout(h, 'opportunities.move', a.id));
    expect(raised.map((e) => e.after?.pipelineId)).toEqual([q.id]);
  });

  it('trashing a Contact takes its Opportunities to the trash, and restoring it brings back exactly those, values intact', async () => {
    const p = await pipeline(h);
    const q = await pipeline(h);
    const c = await contact(h);
    const a = await opportunity(h, p, { contactId: c.id, stageId: stage(p, 'Proposal'), value: { amountMicros: 5_500_000 } });
    const b = await opportunity(h, q, { contactId: c.id, value: { amountMicros: 7_250_000 } });
    await won(b.id, '2031-09-09');
    const t = await opportunity(h, p, { contactId: c.id, value: { amountMicros: 1_000_000 }, status: 'lost', lostReason: 'Price' });
    ok(await owner().call('opportunities.delete', { id: t.id }), 'trashing one before the Contact');
    const before = await rowsOf([a.id, b.id]);
    ok(await owner().call('contacts.delete', { id: c.id }), 'trashing the Contact');
    const gone = await rowsOf([a.id, b.id]);
    expect([gone.get(a.id)?.deleted, gone.get(b.id)?.deleted]).toEqual([true, true]);
    expect((await boardOf(owner(), p.id)).count).toBe(0);
    expect(wonIn(await forecastOf(owner(), q.id), '2031-09')).toBe(0);
    ok(await owner().call('contacts.restore', { id: c.id }), 'restoring the Contact');
    expect(await rowsOf([a.id, b.id])).toEqual(before);
    expect((await rowOf(t.id)).deleted).toBe(true);
    expect(wonIn(await forecastOf(owner(), q.id), '2031-09')).toBe(7_250_000);
  });

  it('regression: trashing a Contact leaves won revenue counting its won Opportunity', async () => {
    const day = '2012-03-12';
    const p = await pipeline(h);
    const c = await contact(h);
    const b = await opportunity(h, p, { contactId: c.id, ownerId: userId(h, 'Kim'), value: { amountMicros: 3_300_000 } });
    await won(b.id, day);
    await wonFactKept(b.id, day);
    const before = await wonRevenueSeen(day);
    ok(await owner().call('contacts.delete', { id: c.id }), 'trashing the Contact');
    const trashed = await wonRevenueSeen(day);
    ok(await owner().call('contacts.restore', { id: c.id }), 'restoring the Contact');
    const back = await wonRevenueSeen(day);
    expect({ before, trashed, back }).toEqual({ before: { owner: 3_300_000, kim: 3_300_000 }, trashed: { owner: 0, kim: 0 }, back: { owner: 3_300_000, kim: 3_300_000 } });
  });
});

describe('pipelines: removing stages, deleting, restoring and undoing', () => {
  it('a stage holding only a trashed Opportunity needs moveTo naming a kept stage; with it the Opportunity moves and is restored into the kept stage', async () => {
    const p = await pipeline(h);
    const other = await pipeline(h);
    const t = await opportunity(h, p, { stageId: stage(p, 'Proposal') });
    ok(await owner().call('opportunities.delete', { id: t.id }), 'trashing it');
    const keep = p.stages.filter((s) => s.name !== 'Proposal').map((s) => ({ id: s.id, name: s.name }));
    const codes = [
      code(await owner().call('pipelines.update', { id: p.id, stages: keep })),
      code(await owner().call('pipelines.update', { id: p.id, stages: keep, moveTo: { [stage(p, 'Proposal')]: stage(p, 'Proposal') } })),
      code(await owner().call('pipelines.update', { id: p.id, stages: keep, moveTo: { [stage(p, 'Proposal')]: stage(other, 'New') } })),
    ];
    expect(codes).toEqual(['invalid_input', 'invalid_input', 'invalid_input']);
    expect(await stageIdsOf(p.id)).toContain(stage(p, 'Proposal'));
    ok(await owner().call('pipelines.update', { id: p.id, stages: keep, moveTo: { [stage(p, 'Proposal')]: stage(p, 'Won') } }), 'removing Proposal');
    expect((await rowOf(t.id)).stage_id).toBe(stage(p, 'Won'));
    const back = ok<OpportunityOut>(await owner().call('opportunities.restore', { id: t.id }), 'restoring it');
    expect(back.stageId).toBe(stage(p, 'Won'));
  });

  it('deleting a pipeline takes its Opportunities to the trash; restoring it, or undoing the delete, brings back the board as it was', async () => {
    const p = await pipeline(h);
    await opportunity(h, p, { value: { amountMicros: 1_500_000 } });
    await opportunity(h, p, { stageId: stage(p, 'Proposal'), value: { amountMicros: 2_500_000 } });
    const w = await opportunity(h, p, { stageId: stage(p, 'Won'), value: { amountMicros: 3_500_000 } });
    await won(w.id);
    const strip = (b: Board) => ({ ids: b.opportunities.map((o) => o.id).sort(), stages: b.stages });
    const before = strip(await boardOf(owner(), p.id));
    const deleted = ok<{ opportunities: number }>(await owner().call('pipelines.delete', { id: p.id }), 'deleting it');
    expect(deleted.opportunities).toBe(3);
    expect([
      code(await owner().call('pipelines.get', { id: p.id })),
      code(await owner().call('opportunities.get', { id: w.id })),
      code(await owner().call('opportunities.forecast', { pipelineId: p.id })),
    ]).toEqual(['not_found', 'not_found', 'not_found']);
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring it');
    expect(strip(await boardOf(owner(), p.id))).toEqual(before);
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting it again');
    ok(await undo(owner(), await entryAbout(h, 'pipelines.delete', p.id)), 'undoing the delete');
    expect(strip(await boardOf(owner(), p.id))).toEqual(before);
  });

  it('regression: deleting a pipeline leaves won revenue counting its won Opportunity', async () => {
    const day = '2012-04-13';
    const p = await pipeline(h);
    const w = await opportunity(h, p, { ownerId: userId(h, 'Kim'), value: { amountMicros: 6_600_000 } });
    await won(w.id, day);
    await wonFactKept(w.id, day);
    const before = await wonRevenueSeen(day);
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting it');
    const trashed = await wonRevenueSeen(day);
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring it');
    const back = await wonRevenueSeen(day);
    expect({ before, trashed, back }).toEqual({ before: { owner: 6_600_000, kim: 6_600_000 }, trashed: { owner: 0, kim: 0 }, back: { owner: 6_600_000, kim: 6_600_000 } });
  });

  it('opportunities.restore refuses an Opportunity whose pipeline is in the trash', async () => {
    const p = await pipeline(h);
    const t = await opportunity(h, p);
    ok(await owner().call('opportunities.delete', { id: t.id }), 'trashing it');
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline');
    expect(code(await owner().call('opportunities.restore', { id: t.id }))).toBe('invalid_input');
    expect((await rowOf(t.id)).deleted).toBe(true);
  });

  it('regression: undoing the delete of an Opportunity whose pipeline went to the trash since brings it back live in the deleted pipeline', async () => {
    const p = await pipeline(h);
    const t = await opportunity(h, p);
    ok(await owner().call('opportunities.delete', { id: t.id }), 'trashing it');
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline');
    const undone = await undo(owner(), await entryAbout(h, 'opportunities.delete', t.id));
    expect(code(undone), said(undone)).toBe('invalid_input');
    expect({ live: !(await rowOf(t.id)).deleted, pipelineDeleted: await pipelineDeleted(p.id) }).toEqual({ live: false, pipelineDeleted: true });
  });

  it("regression: restoring a Contact whose Opportunity's pipeline went to the trash since brings the Opportunity back live in the deleted pipeline", async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const o = await opportunity(h, p, { contactId: c.id });
    ok(await owner().call('contacts.delete', { id: c.id }), 'trashing the Contact');
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting the pipeline');
    ok(await owner().call('contacts.restore', { id: c.id }), 'restoring the Contact');
    expect({ opportunityDeleted: (await rowOf(o.id)).deleted, pipelineDeleted: await pipelineDeleted(p.id) }).toEqual({ opportunityDeleted: true, pipelineDeleted: true });
    const alone = await owner().call('opportunities.restore', { id: o.id });
    expect(code(alone), said(alone)).toBe('invalid_input');
  });

  it('regression: restoring a Company, after its Contact got a new open Opportunity in the pipeline, gives the Contact two open Opportunities there', async () => {
    const p = await pipeline(h);
    const c = await contact(h);
    const k = await company(h);
    const first = await opportunity(h, p, { contactId: c.id, companyId: k.id });
    ok(await owner().call('companies.delete', { id: k.id }), 'trashing the Company');
    const second = await opportunity(h, p, { contactId: c.id });
    ok(await owner().call('companies.restore', { id: k.id }), 'restoring the Company');
    expect(await openOf(h, c.id, p.id)).toEqual([second.id]);
    expect((await rowOf(first.id)).deleted).toBe(true);
    const alone = await owner().call('opportunities.restore', { id: first.id });
    expect(code(alone), said(alone)).toBe('invalid_input');
  });

  it('regression: undoing a move after its old stage was removed puts the Opportunity in a stage its pipeline no longer has', async () => {
    const p = await pipeline(h);
    const o = await opportunity(h, p);
    ok(await owner().call('opportunities.move', { id: o.id, stageId: stage(p, 'Proposal') }), 'moving it to Proposal');
    ok(await owner().call('pipelines.update', { id: p.id, stages: p.stages.filter((s) => s.name !== 'New').map((s) => ({ id: s.id, name: s.name })) }), 'removing the empty New');
    const undone = await undo(owner(), await entryAbout(h, 'opportunities.move', o.id));
    expect(code(undone), said(undone)).toBe('invalid_input');
    expect((await rowOf(o.id)).stage_id).toBe(stage(p, 'Proposal'));
  });

  it('regression: undoing a move to another pipeline, after the pipeline it came from was deleted, puts the Opportunity back live in the deleted pipeline', async () => {
    const p = await pipeline(h);
    const q = await pipeline(h);
    const o = await opportunity(h, p);
    ok(await owner().call('opportunities.move', { id: o.id, pipelineId: q.id }), 'moving it to the other pipeline');
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting the empty pipeline');
    const undone = await undo(owner(), await entryAbout(h, 'opportunities.move', o.id));
    expect(code(undone), said(undone)).toBe('invalid_input');
    const now = await rowOf(o.id);
    expect({ live: !now.deleted, pipelineId: now.pipeline_id }).toEqual({ live: true, pipelineId: q.id });
  });

  it('undoing an earlier rename, after a stage was added and an Opportunity moved into it, leaves the Opportunity in a stage the pipeline has', async () => {
    const p = await pipeline(h, ['New']);
    const o = await opportunity(h, p);
    ok(await owner().call('pipelines.update', { id: p.id, name: fresh('Renamed') }), 'renaming it');
    const renameEntry = await entryAbout(h, 'pipelines.update', p.id);
    const grown = ok<PipelineOut>(await owner().call('pipelines.update', { id: p.id, stages: [{ id: stage(p, 'New'), name: 'New' }, { name: 'Late' }] }), 'adding Late');
    ok(await owner().call('opportunities.move', { id: o.id, stageId: stage(grown, 'Late') }), 'moving into Late');
    await undo(owner(), renameEntry);
    expect(await stageIdsOf(p.id)).toContain((await rowOf(o.id)).stage_id);
  });

  it('undoing a pipeline restore, after an Opportunity was added to it, is refused and leaves both live', async () => {
    const p = await pipeline(h);
    ok(await owner().call('pipelines.delete', { id: p.id }), 'deleting it');
    ok(await owner().call('pipelines.restore', { id: p.id }), 'restoring it');
    const restoreEntry = await entryAbout(h, 'pipelines.restore', p.id);
    const added = await opportunity(h, p);
    const undone = await undo(owner(), restoreEntry);
    expect(code(undone), said(undone)).toBe('invalid_input');
    expect({ pipelineDeleted: await pipelineDeleted(p.id), opportunityDeleted: (await rowOf(added.id)).deleted }).toEqual({ pipelineDeleted: false, opportunityDeleted: false });
  });
});
