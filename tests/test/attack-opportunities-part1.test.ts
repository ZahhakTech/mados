// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { download, holdersOf, phone, setDuplicates } from './attack-contacts.ts';
import {
  OWNER,
  asAssigned,
  code,
  contact,
  email,
  entryAbout,
  eventTypes,
  fresh,
  getOpportunity,
  ok,
  openOf,
  opportunity,
  pipeline,
  rest,
  said,
  stage,
  storedOpportunity,
  undo,
  userId,
  type OpportunityOut,
  type PipelineOut,
} from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, bootRecords, drain, job, loggedBy, type RoleSpec } from './attack-records.ts';
import { csvCells } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const sam = () => rest(h, 'Sam');
const kim = () => rest(h, 'Kim');

const DEALS: RoleSpec = { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS } };

async function entriesIn(subAccount = 'Acme'): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id]);
  return Number(rows[0]?.n ?? 0);
}

async function anyHolder(value: string): Promise<{ id: string; sub_account_id: string; deleted: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ id: string; sub_account_id: string; deleted: boolean }>(
    `SELECT c.id, c.sub_account_id, r.deleted_at IS NOT NULL AS deleted FROM contacts c JOIN records r ON r.sub_account_id = c.sub_account_id AND r.id = c.id
     WHERE c.emails @> $1::jsonb ORDER BY c.id`,
    [JSON.stringify([{ value }])],
  );
  return rows;
}

async function namedDeals(name: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM opportunities WHERE name = $1', [name]);
  return rows.map((r) => r.id);
}

async function deletedAt(id: string): Promise<Date | null> {
  const { rows } = await h.pools.admin.query<{ deleted_at: Date | null }>('SELECT deleted_at FROM records WHERE id = $1', [id]);
  return rows[0]?.deleted_at ?? null;
}

async function bulkJobs(): Promise<number> {
  return Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM bulk_jobs')).rows[0]?.n ?? 0);
}

async function bulkSet(d: Driver, ids: string[], field: string, value: unknown) {
  const started = ok<{ id: string }>(await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids }, action: { type: 'update', field, value } }), `bulk setting ${field} to ${JSON.stringify(value)}`);
  await drain(h);
  return job(d, started.id);
}

const failedReasons = (j: Awaited<ReturnType<typeof bulkSet>>) => (j.results ?? []).filter((r) => r.outcome === 'failed');

async function dealField(name: string): Promise<{ id: string; key: string }> {
  return ok(await owner().call('custom-fields.create', { kind: 'opportunity', name: fresh(name), type: 'text' }), `adding the field ${name}`);
}

interface ListOut {
  opportunities: (OpportunityOut & { fields: Record<string, unknown> })[];
  count: number;
  cardFields?: string[];
  stages?: { stageId: string; count: number; total: { amountMicros: number; currency: string } }[];
}

const LINKED = ['linked.contact.name', 'linked.contact.email', 'linked.contact.phone', 'linked.contact.tags'] as const;

function linkedOf(list: ListOut, id: string): Record<string, unknown> {
  const o = list.opportunities.find((x) => x.id === id);
  if (!o) throw new Error(`${id} is not on the list: ${JSON.stringify(list).slice(0, 400)}`);
  return Object.fromEntries(LINKED.map((k) => [k, o.fields[k] ?? null]));
}

const textOf = (value: unknown) => JSON.stringify(value ?? null);

interface ExportOut {
  id: string;
  status: string;
  count: number;
  fileId: string | null;
}

function csvRows(text: string): string[][] {
  return text
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => csvCells(`${line}\n`));
}

interface TimelineOut {
  entries: { type: string; refId: string | null; field: string | null; summary: string; at: string }[];
}

async function timeline(d: Driver, recordId: string): Promise<Outcome> {
  return d.call('records.timeline.list', { recordId, types: ['opportunity'] });
}

interface ReportOut {
  pipelineId: string;
  total: number;
  stages: { stageId: string; reached: number; movedOn: number }[];
  statuses: { open: number; won: number; lost: number; abandoned: number };
  winRate: number | null;
  lostReasons: { reason: string | null; count: number; value: { amountMicros: number; currency: string } }[];
  averageWon: { amountMicros: number; currency: string } | null;
  averageDaysToWin: number | null;
}

function dayAfter(instant: string, days: number): string {
  return new Date(Date.parse(`${instant.slice(0, 10)}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

async function wonRevenue(d: Driver, pipelineId: string, from: string, to: string, want: number | null): Promise<number | null> {
  const until = Date.now() + 15_000;
  for (;;) {
    const result = ok<{ total: { value: number | null } }>(
      await d.call('metrics.query', { metric: 'opportunities.won-revenue', period: { from, to }, timeZone: 'UTC', filter: { field: 'pipelineId', op: 'is', value: pipelineId } }),
      'reading won revenue',
    );
    const last = result.total.value;
    if (last === want || Date.now() > until) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe('opportunities.create with newContact', () => {
  it('adds the Contact and the Opportunity on one Activity log entry, and one undo takes both back', async () => {
    const p = await pipeline(h);
    const mail = email('newcontact');
    const name = fresh('Kitchen refit');
    const before = await entriesIn();
    const logged = await loggedBy(h, 'opportunities.create', () =>
      owner().call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Imogen', lastName: 'Thackeray', email: mail, phone: phone() } }),
    );
    const deal = ok<OpportunityOut>(logged.outcome, 'adding with a new Contact');
    const [made] = await holdersOf(h, mail);
    expect(made, 'the new Contact').toBeDefined();
    expect(deal.contactId).toBe(made);
    const person = ok<{ firstName: string; lastName: string | null; email: string | null }>(await owner().call('contacts.get', { id: made }), 'reading the new Contact');
    expect({ firstName: person.firstName, lastName: person.lastName, email: person.email }).toEqual({ firstName: 'Imogen', lastName: 'Thackeray', email: mail });
    expect(logged.entries).toBe(1);
    expect(await entriesIn(), 'one entry in Acme, the nested contacts.create on it').toBe(before + 1);
    expect([...new Set(logged.lines.map((l) => l.kind))].sort()).toEqual(['contact', 'opportunity']);
    const undone = ok<{ conflicts: unknown[] }>(await undo(owner(), await entryAbout(h, 'opportunities.create', deal.id)), 'undoing the add');
    expect(undone.conflicts, JSON.stringify(undone)).toEqual([]);
    expect(await deletedAt(deal.id), 'the Opportunity is in the trash').not.toBeNull();
    expect(await deletedAt(made ?? ''), 'the Contact is in the trash').not.toBeNull();
  });

  it('is refused when both contactId and newContact are given, and nothing is made', async () => {
    const p = await pipeline(h);
    const existing = await contact(h);
    const mail = email('both');
    const name = fresh('Both given');
    const outcome = await owner().call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, contactId: existing.id, newContact: { firstName: 'Twice', email: mail } });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
    expect(await anyHolder(mail)).toEqual([]);
    expect(await namedDeals(name)).toEqual([]);
  });

  it('an empty newContact is refused', async () => {
    const p = await pipeline(h);
    const outcome = await owner().call('opportunities.create', { name: fresh('Nobody'), pipelineId: p.id, stageId: p.stages[0]?.id, newContact: {} });
    expect(code(outcome), said(outcome)).toBe('invalid_input');
  });

  async function withoutContactsCreate(): Promise<{ outcome: Outcome; mail: string; name: string }> {
    const p = await pipeline(h);
    const mail = email('noright');
    const name = fresh('No Contacts right');
    const outcome = await asRole(h, 'Sam', { rights: { opportunities: STAFF_ACTIONS, contacts: ['view', 'edit'] } }, async () => {
      const control = await sam().call('opportunities.create', { name: fresh('Existing Contact'), pipelineId: p.id, stageId: p.stages[0]?.id, contactId: (await contact(h)).id });
      expect(code(control), said(control)).toBe('ok');
      return sam().call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Unwelcome', email: mail } });
    });
    return { outcome, mail, name };
  }

  it('a caller who may add Opportunities but not Contacts is refused, and neither is made', async () => {
    const { outcome, mail, name } = await withoutContactsCreate();
    expect(code(outcome), said(outcome)).not.toBe('ok');
    expect(await anyHolder(mail)).toEqual([]);
    expect(await namedDeals(name)).toEqual([]);
  });

  it('regression: a caller who may add Opportunities but not Contacts is answered internal, not forbidden, when giving newContact', async () => {
    const { outcome } = await withoutContactsCreate();
    expect(code(outcome), said(outcome)).toBe('forbidden');
  });

  it("contacts.create's duplicate rules hold: an email already held is refused where duplicates are not allowed, and no Opportunity is made", async () => {
    const p = await pipeline(h);
    const held = await contact(h, { firstName: 'Original' });
    const name = fresh('Duplicate person');
    await setDuplicates(h, 'not-allowed');
    try {
      const outcome = await owner().call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Copy', email: held.email ?? '' } });
      expect(code(outcome), said(outcome)).toBe('invalid_input');
    } finally {
      await setDuplicates(h, 'allowed');
    }
    expect(await holdersOf(h, held.email ?? '')).toEqual([held.id]);
    expect(await namedDeals(name)).toEqual([]);
  });

  it('a refusal after contacts.create ran (a lost reason not on the list, an owner who is no User) leaves no Contact behind', async () => {
    const p = await pipeline(h);
    for (const extra of [{ status: 'lost', lostReason: 'Ran out of patience' }, { ownerId: '01900000-0000-7000-8000-000000000abc' }]) {
      const mail = email('atomic');
      const name = fresh('Half made');
      const outcome = await owner().call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Ghost', email: mail }, ...extra });
      expect(code(outcome), `${JSON.stringify(extra)}: ${said(outcome)}`).toBe('invalid_input');
      expect(await anyHolder(mail), JSON.stringify(extra)).toEqual([]);
      expect(await namedDeals(name), JSON.stringify(extra)).toEqual([]);
    }
  });

  it("the new Contact lands in the caller's Sub-account only", async () => {
    const p = await pipeline(h, ['New', 'Won'], 'Birch');
    const mail = email('birch');
    const deal = ok<OpportunityOut>(
      await rest(h, OWNER, 'Birch').call('opportunities.create', { name: fresh('Birch deal'), pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Rosalind', email: mail } }),
      'adding in Birch',
    );
    const holders = await anyHolder(mail);
    expect(holders.map((x) => x.sub_account_id)).toEqual([h.world.subAccount('Birch').id]);
    expect(code(await owner().call('contacts.get', { id: deal.contactId }))).toBe('not_found');
    expect(code(await rest(h, OWNER, 'Birch').call('contacts.get', { id: deal.contactId }))).toBe('ok');
  });

  it('a User on "assigned to me only" reads back the Opportunity and the Contact she added together', async () => {
    const p = await pipeline(h);
    const mail = email('kimnew');
    await asAssigned(h, 'Kim', async () => {
      const deal = ok<OpportunityOut>(
        await kim().call('opportunities.create', { name: fresh('Kims new'), pipelineId: p.id, stageId: p.stages[0]?.id, newContact: { firstName: 'Florence', email: mail } }),
        'Kim adding with a new Contact',
      );
      expect(code(await kim().call('opportunities.get', { id: deal.id }))).toBe('ok');
      const read = await kim().call('contacts.get', { id: deal.contactId });
      expect(code(read), said(read)).toBe('ok');
    });
  });
});

describe('records.bulk.start update on Opportunities', () => {
  it('sets the value as { amountMicros } and as { amount }, on one entry that one undo takes back', async () => {
    const p = await pipeline(h);
    const a = await opportunity(h, p, { value: { amountMicros: 1_000_000 } });
    const b = await opportunity(h, p, { value: { amountMicros: 2_000_000 } });
    const first = await bulkSet(owner(), [a.id, b.id], 'value', { amountMicros: 2_400_000_000 });
    expect({ status: first.status, done: first.done, failed: first.failed }).toEqual({ status: 'finished', done: 2, failed: 0 });
    expect((await getOpportunity(h, a.id)).value.amountMicros).toBe(2_400_000_000);
    const second = await bulkSet(owner(), [a.id, b.id], 'value', { amount: 1250.5 });
    expect(second.done).toBe(2);
    expect((await getOpportunity(h, b.id)).value).toEqual({ amountMicros: 1_250_500_000, currency: 'USD' });
    ok(await undo(owner(), await entryAbout(h, 'records.bulk.start', a.id)), 'undoing the second edit');
    expect((await getOpportunity(h, a.id)).value.amountMicros).toBe(2_400_000_000);
    expect((await getOpportunity(h, b.id)).value.amountMicros).toBe(2_400_000_000);
  });

  it('sets the source and the expected close date, and null clears each', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { source: 'Walk-in' });
    expect((await bulkSet(owner(), [deal.id], 'source', 'Referral from Dana')).done).toBe(1);
    expect((await getOpportunity(h, deal.id) as OpportunityOut & { source: string | null }).source).toBe('Referral from Dana');
    expect((await bulkSet(owner(), [deal.id], 'source', null)).done).toBe(1);
    expect((await getOpportunity(h, deal.id) as OpportunityOut & { source: string | null }).source).toBeNull();
    expect((await bulkSet(owner(), [deal.id], 'expectedCloseDate', '2026-12-24')).done).toBe(1);
    expect((await getOpportunity(h, deal.id) as OpportunityOut & { expectedCloseDate: string | null }).expectedCloseDate).toBe('2026-12-24');
    expect((await bulkSet(owner(), [deal.id], 'expectedCloseDate', null)).done).toBe(1);
    expect((await getOpportunity(h, deal.id) as OpportunityOut & { expectedCloseDate: string | null }).expectedCloseDate).toBeNull();
  });

  it("takes the status as a plain string: 'won' closes them today, 'lost' with no reason", async () => {
    const p = await pipeline(h);
    const a = await opportunity(h, p);
    const b = await opportunity(h, p);
    expect((await bulkSet(owner(), [a.id], 'status', 'won')).done).toBe(1);
    const won = await getOpportunity(h, a.id);
    expect({ status: won.status, closed: won.closedOn !== null }).toEqual({ status: 'won', closed: true });
    expect((await bulkSet(owner(), [b.id], 'status', 'lost')).done).toBe(1);
    const lost = await getOpportunity(h, b.id);
    expect({ status: lost.status, lostReason: lost.lostReason }).toEqual({ status: 'lost', lostReason: null });
  });

  it('refuses an invalid value before the job starts: no job, no entry, nothing changed', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amountMicros: 5_000_000 }, source: 'Walk-in' });
    const tries: [string, unknown][] = [
      ['value', { amount: -5 }],
      ['value', { amountMicros: 1.5 }],
      ['value', { amount: 10, currency: 'EUR' }],
      ['value', 'a lot'],
      ['value', null],
      ['source', ''],
      ['source', '   '],
      ['source', 42],
      ['source', 'x'.repeat(301)],
      ['expectedCloseDate', '2026-02-30'],
      ['expectedCloseDate', '24/12/2026'],
      ['expectedCloseDate', 20261224],
      ['status', 'closed'],
      ['status', { status: 'lost', lostReason: 'Not on the list' }],
    ];
    for (const [field, value] of tries) {
      const jobs = await bulkJobs();
      const entries = await entriesIn();
      const outcome = await owner().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action: { type: 'update', field, value } });
      expect(code(outcome), `${field} ${JSON.stringify(value)}: ${said(outcome)}`).toBe('invalid_input');
      expect(await bulkJobs(), `${field} ${JSON.stringify(value)} started a job`).toBe(jobs);
      expect(await entriesIn(), `${field} ${JSON.stringify(value)} wrote an entry`).toBe(entries);
    }
    await drain(h);
    const now = (await getOpportunity(h, deal.id)) as OpportunityOut & { source: string | null; expectedCloseDate: string | null };
    expect({ value: now.value.amountMicros, source: now.source, close: now.expectedCloseDate, status: now.status }).toEqual({ value: 5_000_000, source: 'Walk-in', close: null, status: 'open' });
  });

  it('won revenue follows a bulk value change on a won deal and its undo', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amount: 1000 } });
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won', closedOn: '2031-03-14' }), 'winning it on 14 March 2031');
    const from = '2031-03-01T00:00:00.000Z';
    const to = '2031-04-01T00:00:00.000Z';
    expect(await wonRevenue(owner(), p.id, from, to, 1_000_000_000), 'won revenue before').toBe(1_000_000_000);
    expect((await bulkSet(owner(), [deal.id], 'value', { amount: 2500 })).done).toBe(1);
    const entry = await entryAbout(h, 'records.bulk.start', deal.id);
    expect(await eventTypes(h, entry)).toContain('opportunities.won-revenue');
    expect(await wonRevenue(owner(), p.id, from, to, 2_500_000_000), 'won revenue after the bulk edit').toBe(2_500_000_000);
    ok(await undo(owner(), entry), 'undoing the bulk edit');
    expect((await getOpportunity(h, deal.id)).value.amountMicros).toBe(1_000_000_000);
    expect(await eventTypes(h, await entryAbout(h, 'activity-log.undo', deal.id))).toContain('opportunities.won-revenue');
    expect(await wonRevenue(owner(), p.id, from, to, 1_000_000_000), 'won revenue after the undo').toBe(1_000_000_000);
  });

  it("reopening in bulk keeps one open Opportunity per Contact: of two lost ones, one opens and the other fails; one beside an open one fails", async () => {
    const p = await pipeline(h);
    const person = await contact(h);
    const a = await opportunity(h, p, { contactId: person.id, status: 'lost' });
    const b = await opportunity(h, p, { contactId: person.id, status: 'lost' });
    const both = await bulkSet(owner(), [a.id, b.id], 'status', 'open');
    expect({ done: both.done, failed: both.failed }, JSON.stringify(both.results)).toEqual({ done: 1, failed: 1 });
    expect(failedReasons(both)[0]?.reason ?? '').toMatch(/open/i);
    expect(await openOf(h, person.id, p.id)).toHaveLength(1);
    const other = await contact(h);
    await opportunity(h, p, { contactId: other.id });
    const closed = await opportunity(h, p, { contactId: other.id, status: 'won' });
    const beside = await bulkSet(owner(), [closed.id], 'status', { status: 'open' });
    expect({ done: beside.done, failed: beside.failed }).toEqual({ done: 0, failed: 1 });
    expect(await openOf(h, other.id, p.id)).toHaveLength(1);
  });

  it('a hidden custom field is refused in bulk as unknown', async () => {
    const p = await pipeline(h);
    const note = await dealField('Bulk hidden note');
    const deal = await opportunity(h, p, { fields: { [note.key]: 'Kept' } });
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: [note.key] }, async () => {
      const outcome = await kim().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action: { type: 'update', field: note.key, value: 'Changed unseen' } });
      expect(code(outcome), said(outcome)).toBe('invalid_input');
    });
  });

  it("regression: a Role hiding an Opportunity's value or source still sets it in bulk", async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amount: 300 }, source: 'Walk-in' });
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value', 'source'] }, async () => {
      for (const [field, value] of [
        ['value', { amount: 1 }],
        ['source', 'Changed unseen'],
      ] as const) {
        const outcome = await kim().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action: { type: 'update', field, value } });
        await drain(h);
        expect(code(outcome), `${field}: ${said(outcome)}`).toBe('invalid_input');
      }
    });
    const now = (await getOpportunity(h, deal.id)) as OpportunityOut & { source: string | null };
    expect({ value: now.value.amountMicros, source: now.source }).toEqual({ value: 300_000_000, source: 'Walk-in' });
  });

  it('the same Role, hiding nothing, reads and renames an Opportunity', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amount: 300 } });
    await asRole(h, 'Kim', DEALS, async () => {
      const read = await kim().call('opportunities.get', { id: deal.id });
      const renamed = await kim().call('opportunities.update', { id: deal.id, name: fresh('Renamed') });
      expect({ read: code(read), renamed: code(renamed) }, `${said(read)} | ${said(renamed)}`).toEqual({ read: 'ok', renamed: 'ok' });
      expect((read.ok ? (read.data as OpportunityOut) : null)?.value.amountMicros).toBe(300_000_000);
    });
  });

  it('regression: a Role hiding the value cannot read or rename an Opportunity: opportunities.get and .update answer internal', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amount: 300 } });
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value'] }, async () => {
      const read = await kim().call('opportunities.get', { id: deal.id });
      const renamed = await kim().call('opportunities.update', { id: deal.id, name: fresh('Renamed') });
      expect({ read: code(read), renamed: code(renamed) }, `${said(read)} | ${said(renamed)}`).toEqual({ read: 'ok', renamed: 'ok' });
      for (const answer of [read, renamed]) {
        expect(answer.ok && 'value' in (answer.data as Record<string, unknown>), said(answer)).toBe(false);
        expect(JSON.stringify(answer)).not.toContain('300000000');
      }
      const listed = ok<ListOut>(await kim().call('opportunities.list', { filter: { field: 'name', op: 'is', value: (renamed.ok ? (renamed.data as OpportunityOut) : deal).name } }), 'Kim listing');
      expect(listed.opportunities.map((o) => o.id)).toEqual([deal.id]);
      expect(JSON.stringify(listed)).not.toContain('300000000');
    });
  });

  it('a Role hiding the value is refused the forecast and the report, which the Owner reads', async () => {
    const p = await pipeline(h);
    await opportunity(h, p, { value: { amount: 300 } });
    expect(code(await owner().call('opportunities.forecast', { pipelineId: p.id }))).toBe('ok');
    expect(code(await owner().call('opportunities.report', { pipelineId: p.id }))).toBe('ok');
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value'] }, async () => {
      for (const tool of ['opportunities.forecast', 'opportunities.report']) {
        const outcome = await kim().call(tool, { pipelineId: p.id });
        expect(code(outcome), `${tool}: ${said(outcome)}`).toBe('forbidden');
      }
    });
  });

  it("regression: a Role hiding the value is refused the board (invalid_input at sum) instead of reading its stage counts without totals", async () => {
    const p = await pipeline(h);
    await opportunity(h, p, { value: { amount: 300 } });
    await opportunity(h, p, { value: { amount: 450 } });
    const board = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id }), 'the Owner reading the board');
    expect(board.stages?.find((s) => s.stageId === p.stages[0]?.id)).toMatchObject({ count: 2, total: { amountMicros: 750_000_000 } });
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value'] }, async () => {
      const hers = ok<ListOut>(await kim().call('opportunities.list', { pipelineId: p.id }), 'Kim reading the board');
      const first = hers.stages?.find((s) => s.stageId === p.stages[0]?.id) as Record<string, unknown> | undefined;
      expect(first?.['count'], JSON.stringify(hers.stages)).toBe(2);
      expect(hers.stages?.every((s) => !('total' in s)), JSON.stringify(hers.stages)).toBe(true);
      expect(JSON.stringify(hers)).not.toContain('750000000');
    });
  });
});

describe('opportunities.export.start and .get', () => {
  it("writes stage and pipeline by name and values in units with the currency's decimals: 2,400 as 2400.00, half a unit as 0.50", async () => {
    const p = await pipeline(h, ['New', 'Proposal', 'Won'], 'Acme', fresh('Export pipeline'));
    const a = await opportunity(h, p, { name: fresh('Units deal'), value: { amount: 2400 }, stageId: stage(p, 'Proposal') });
    const b = await opportunity(h, p, { name: fresh('Half deal'), value: { amountMicros: 500_000 } });
    const done = ok<ExportOut>(await owner().call('opportunities.export.start', { selection: { ids: [a.id, b.id] }, columns: ['name', 'pipelineId', 'stageId', 'status', 'value', 'currency'] }), 'exporting');
    expect(done.count).toBe(2);
    const rows = csvRows(await download(h, owner(), done.fileId ?? ''));
    expect(rows[0]).toEqual(['name', 'pipelineId', 'stageId', 'status', 'value', 'currency']);
    expect(rows.slice(1).sort((x, y) => (x[0] ?? '').localeCompare(y[0] ?? ''))).toEqual(
      [
        [a.name, p.name, 'Proposal', 'open', '2400.00', 'USD'],
        [b.name, p.name, 'New', 'open', '0.50', 'USD'],
      ].sort((x, y) => (x[0] ?? '').localeCompare(y[0] ?? '')),
    );
  });

  it('writes formula-looking names, sources, tags, pipelines and stages inert', async () => {
    const p = await pipeline(h, ['=1+2 stage', 'Next'], 'Acme', `@${fresh('Pipe')}`);
    const live = ['=HYPERLINK("https://evil.example/x","Open")', ' =1+1', '"=2+2', '+SUM(A1:A9)', '@cmd', '-2+3*cmd'];
    const ids: string[] = [];
    for (const [i, text] of live.entries()) {
      ids.push((await opportunity(h, p, { name: `${text} ${fresh('n')}`, source: text, tags: [`${text} tag ${i}`] })).id);
    }
    const done = ok<ExportOut>(await owner().call('opportunities.export.start', { selection: { ids }, columns: ['name', 'source', 'tags', 'pipelineId', 'stageId'] }), 'exporting');
    expect(done.count).toBe(live.length);
    const cells = csvRows(await download(h, owner(), done.fileId ?? '')).flat();
    expect(cells.some((c) => c.includes('=1+2 stage')) && cells.some((c) => c.includes(p.name)), 'the stage and pipeline are in the file').toBe(true);
    expect(cells.filter((c) => /^[ \u00a0"]*[=+\-@\t\r]/.test(c))).toEqual([]);
  });

  it('holds only what the caller sees: under "assigned to me only" Kim exports her own; Sam, limited out of a pipeline, exports only the one of it he owns', async () => {
    const p = await pipeline(h);
    const hers = await opportunity(h, p, { name: fresh('Kims export'), ownerId: userId(h, 'Kim') });
    const theirs = await opportunity(h, p, { name: fresh('Not Kims export') });
    const all = ok<ExportOut>(await owner().call('opportunities.export.start', { selection: { ids: [hers.id, theirs.id] }, columns: ['name'] }), 'the Owner exporting');
    expect(all.count).toBe(2);
    await asAssigned(h, 'Kim', async () => {
      const done = ok<ExportOut>(await kim().call('opportunities.export.start', { selection: { filter: { field: 'pipelineId', op: 'is', value: p.id } }, columns: ['name'] }), 'Kim exporting');
      const text = await download(h, kim(), done.fileId ?? '');
      expect({ count: done.count, hers: text.includes(hers.name), theirs: text.includes(theirs.name) }).toEqual({ count: 1, hers: true, theirs: false });
    });
    const limited = await pipeline(h);
    const secret = await opportunity(h, limited, { name: fresh('Limited secret') });
    const samOwns = await opportunity(h, limited, { name: fresh('Sams limited'), ownerId: userId(h, 'Sam') });
    ok(await owner().call('pipelines.visibility.set', { id: limited.id, userIds: [userId(h, 'Kim')] }), 'limiting the pipeline to Kim');
    const done = ok<ExportOut>(await sam().call('opportunities.export.start', { selection: { ids: [secret.id, samOwns.id] }, columns: ['name', 'value'] }), 'Sam exporting by ids');
    const text = await download(h, sam(), done.fileId ?? '');
    expect({ count: done.count, secret: text.includes(secret.name), own: text.includes(samOwns.name) }).toEqual({ count: 1, secret: false, own: true });
  });

  it('a Role hiding a field cannot export it, custom or the value; the Owner can', async () => {
    const p = await pipeline(h);
    const commission = await dealField('Commission note');
    const deal = await opportunity(h, p, { fields: { [commission.key]: 'Ten percent' } });
    const mine = ok<ExportOut>(await owner().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name', commission.key, 'value'] }), 'the Owner exporting');
    expect(await download(h, owner(), mine.fileId ?? '')).toContain('Ten percent');
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: [commission.key, 'value'] }, async () => {
      for (const column of [commission.key, 'value']) {
        const outcome = await kim().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name', column] });
        expect(code(outcome), `${column}: ${said(outcome)}`).toBe('invalid_input');
      }
      expect(code(await kim().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name'] }))).toBe('ok');
    });
  });

  it('a field hidden after the export refuses its file to its maker', async () => {
    const p = await pipeline(h);
    const note = await dealField('Margin note');
    const deal = await opportunity(h, p, { fields: { [note.key]: 'Thin margin' } });
    const done = await asRole(h, 'Kim', DEALS, async () => {
      const made = ok<ExportOut>(await kim().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name', note.key] }), 'Kim exporting');
      expect(await download(h, kim(), made.fileId ?? '')).toContain('Thin margin');
      return made;
    });
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: [note.key] }, async () => {
      const link = await kim().call('records.files.link', { fileId: done.fileId });
      expect(code(link), said(link)).not.toBe('ok');
    });
  });

  it('ids of another Sub-account give nothing', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Acme only') });
    const outcome = await rest(h, OWNER, 'Birch').call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name', 'value'] });
    if (outcome.ok) {
      const done = outcome.data as ExportOut;
      expect(done.count).toBe(0);
      expect(await download(h, rest(h, OWNER, 'Birch'), done.fileId ?? '')).not.toContain(deal.name);
    } else {
      expect(code(outcome)).toBe('not_found');
    }
  });

  it("an agent's export waits for a person, writes nothing meanwhile, and once approved gets the file", async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Agent export') });
    const assistant = h.assistant(OWNER, { subAccount: 'Acme' }).driver('mcp');
    const input = { selection: { ids: [deal.id] }, columns: ['name'] };
    const files = async () => Number((await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM opportunity_exports')).rows[0]?.n ?? 0);
    const exportsBefore = await files();
    const asked = await assistant.call('opportunities.export.start', input);
    expect(code(asked), said(asked)).toBe('approval_required');
    const approval = asked.ok ? undefined : asked.error.approval;
    expect(approval?.kind).toBe('bulk-export');
    expect(await files(), 'nothing exported while it waits').toBe(exportsBefore);
    ok(await owner().call('approvals.decide', { id: approval?.id ?? '', decision: 'approve' }), 'the Owner approves');
    const done = ok<ExportOut>(await assistant.call('opportunities.export.start', input, { approvalId: approval?.id ?? '' }), 'the approved export');
    expect(done.count).toBe(1);
    expect(await download(h, assistant, done.fileId ?? '')).toContain(deal.name);
  });

  it('another User can neither read the job nor open its file', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Owners export') });
    const done = ok<ExportOut>(await owner().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name'] }), 'the Owner exporting');
    expect(code(await owner().call('opportunities.export.get', { id: done.id }))).toBe('ok');
    expect(await download(h, owner(), done.fileId ?? '')).toContain(deal.name);
    for (const who of ['Sam', 'Acme Admin']) {
      const read = await rest(h, who).call('opportunities.export.get', { id: done.id });
      expect(code(read), `${who}: ${said(read)}`).toBe('not_found');
      const link = await rest(h, who).call('records.files.link', { fileId: done.fileId });
      expect(code(link), `${who}: ${said(link)}`).not.toBe('ok');
    }
  });
});

describe("the linked Contact's columns", () => {
  it("regression: the linked Contact's name, email, phone and tags come back empty, on the list, the board and the cards", async () => {
    const p = await pipeline(h);
    const number = phone();
    const person = await contact(h, { firstName: 'Octavia', lastName: 'Brennan', phone: number, tags: ['roofing-lead'] });
    const deal = await opportunity(h, p, { contactId: person.id });
    const expected = (linked: Record<string, unknown>) => ({
      name: textOf(linked['linked.contact.name']).includes('Octavia'),
      email: textOf(linked['linked.contact.email']).includes(person.email ?? '-'),
      phone: textOf(linked['linked.contact.phone']).includes(number),
      tags: textOf(linked['linked.contact.tags']).includes('roofing-lead'),
    });
    const all = { name: true, email: true, phone: true, tags: true };
    const list = ok<ListOut>(await owner().call('opportunities.list', { filter: { field: 'name', op: 'is', value: deal.name }, columns: [...LINKED] }), 'listing with linked columns');
    expect(expected(linkedOf(list, deal.id)), JSON.stringify(linkedOf(list, deal.id))).toEqual(all);
    const board = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id, columns: [...LINKED] }), 'the board with linked columns');
    expect(expected(linkedOf(board, deal.id))).toEqual(all);
    ok(await owner().call('opportunities.board.cards.set', { fields: [...LINKED] }), 'choosing them as card fields');
    try {
      const cards = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id }), 'the board with card fields');
      expect(expected(linkedOf(cards, deal.id))).toEqual(all);
    } finally {
      ok(await owner().call('opportunities.board.cards.set', { fields: [] }), 'clearing the card fields');
    }
  });

  it('regression: Kim, on "assigned to me only", gets no value for a Contact she does not own, where the Owner gets them', async () => {
    const p = await pipeline(h);
    const person = await contact(h, { firstName: 'Percival', lastName: 'Ashdown' });
    const deal = await opportunity(h, p, { contactId: person.id, ownerId: userId(h, 'Kim') });
    const asOwner = ok<ListOut>(await owner().call('opportunities.list', { filter: { field: 'name', op: 'is', value: deal.name }, columns: [...LINKED] }), 'the Owner listing');
    expect(textOf(linkedOf(asOwner, deal.id)['linked.contact.email']), 'the Owner sees the email').toContain(person.email ?? '');
    await asAssigned(h, 'Kim', async () => {
      expect(code(await kim().call('contacts.get', { id: person.id })), 'Kim may not see the Contact').toBe('not_found');
      const list = ok<ListOut>(await kim().call('opportunities.list', { filter: { field: 'name', op: 'is', value: deal.name }, columns: [...LINKED] }), 'Kim listing');
      const linked = linkedOf(list, deal.id);
      expect(textOf(linked)).not.toContain(person.email ?? '');
      expect(textOf(linked)).not.toContain('Percival');
    });
  });

  it("a Role hiding the Contact's email gets that column refused on a plain list, while the board answers without it", async () => {
    const p = await pipeline(h);
    const person = await contact(h, { firstName: 'Winifred', lastName: 'Calloway' });
    const deal = await opportunity(h, p, { contactId: person.id });
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['email'] }, async () => {
      const plain = await kim().call('opportunities.list', { filter: { field: 'name', op: 'is', value: deal.name }, columns: ['linked.contact.email'] });
      expect(code(plain), said(plain)).toBe('invalid_input');
      const hers = ok<ListOut>(await kim().call('opportunities.list', { pipelineId: p.id, columns: ['linked.contact.email', 'linked.contact.name'] }), 'Kim reading the board');
      expect(hers.opportunities.some((o) => o.id === deal.id)).toBe(true);
      expect(JSON.stringify(hers)).not.toContain(person.email ?? '');
    });
  });

  it("regression: the board shows a Role hiding email the Contact's name and never the email, where the Owner sees both", async () => {
    const p = await pipeline(h);
    const person = await contact(h, { firstName: 'Winifred', lastName: 'Calloway' });
    const deal = await opportunity(h, p, { contactId: person.id });
    const board = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id, columns: ['linked.contact.email'] }), 'the Owner reading the board');
    expect(textOf(linkedOf(board, deal.id)['linked.contact.email']), 'the Owner sees the email on the board').toContain(person.email ?? '');
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['email'] }, async () => {
      const hers = ok<ListOut>(await kim().call('opportunities.list', { pipelineId: p.id, columns: ['linked.contact.email', 'linked.contact.name'] }), 'Kim reading the board');
      expect(JSON.stringify(hers)).not.toContain(person.email ?? '');
      expect(textOf(linkedOf(hers, deal.id)['linked.contact.name'])).toContain('Winifred');
    });
  });

  it("regression: a Contact with only an email is named by it in linked.contact.name to a Role hiding email", async () => {
    const p = await pipeline(h);
    const mail = email('nameless');
    const person = ok<{ id: string }>(await owner().call('contacts.create', { email: mail }), 'adding a Contact with only an email');
    const deal = await opportunity(h, p, { contactId: person.id });
    const asOwner = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id, columns: ['linked.contact.email'] }), 'the Owner reading the board');
    expect(textOf(linkedOf(asOwner, deal.id)['linked.contact.email']), 'the Owner sees the email').toContain(mail);
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['email'] }, async () => {
      for (const input of [{ pipelineId: p.id, columns: ['linked.contact.name'] }, { filter: { field: 'name', op: 'is', value: deal.name }, columns: ['linked.contact.name'] }]) {
        const list = ok<ListOut>(await kim().call('opportunities.list', input), `Kim listing ${JSON.stringify(input)}`);
        expect(JSON.stringify(list), JSON.stringify(input)).not.toContain(mail);
        expect(linkedOf(list, deal.id)['linked.contact.name'], `${JSON.stringify(input)}: the Contact is still named somehow`).not.toEqual([]);
      }
    });
  });

  it('opportunities.board.cards.set takes linked.contact.* keys, and the board names them among its card fields', async () => {
    const p = await pipeline(h);
    await opportunity(h, p);
    await asRole(h, 'Kim', DEALS, async () => {
      const set = ok<{ fields: string[]; offered: string[] }>(await kim().call('opportunities.board.cards.set', { fields: ['value', 'linked.contact.name', 'linked.contact.email'] }), 'Kim choosing card fields');
      try {
        expect(set.fields).toEqual(['value', 'linked.contact.name', 'linked.contact.email']);
        expect(set.offered).toEqual(expect.arrayContaining([...LINKED]));
        const board = ok<ListOut>(await kim().call('opportunities.list', { pipelineId: p.id }), 'Kim reading the board');
        expect(board.cardFields).toEqual(['value', 'linked.contact.name', 'linked.contact.email']);
      } finally {
        ok(await kim().call('opportunities.board.cards.set', { fields: [] }), 'clearing them');
      }
    });
  });
});

describe("an Opportunity's own timeline", () => {
  it('says it opened in its stage, each move by stage name, and that it closed lost with the reason', async () => {
    const p = await pipeline(h, ['Enquiry', 'Site visit', 'Quote sent']);
    const deal = await opportunity(h, p, { name: fresh('Conservatory') });
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Site visit') }), 'moving to Site visit');
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Quote sent') }), 'moving to Quote sent');
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'lost', lostReason: 'Price' }), 'losing it on price');
    const listed = ok<TimelineOut>(await timeline(owner(), deal.id), 'reading its timeline');
    const summaries = listed.entries.filter((e) => e.type === 'opportunity' && e.refId === deal.id).map((e) => e.summary);
    expect(summaries.some((s) => /opened/i.test(s) && s.includes('Enquiry')), JSON.stringify(summaries)).toBe(true);
    expect(summaries.some((s) => s.includes('Site visit')), JSON.stringify(summaries)).toBe(true);
    expect(summaries.some((s) => s.includes('Quote sent')), JSON.stringify(summaries)).toBe(true);
    expect(summaries.some((s) => /lost/i.test(s) && s.includes('Price')), JSON.stringify(summaries)).toBe(true);
  });

  it('regression: after a move to another pipeline, its timeline names the earlier stages "a stage" and "another stage"', async () => {
    const first = await pipeline(h, ['Lead in', 'Discovery call']);
    const second = await pipeline(h, ['Onboarding', 'Live']);
    const deal = await opportunity(h, first, { name: fresh('Mover') });
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(first, 'Discovery call') }), 'moving within the first pipeline');
    ok(await owner().call('opportunities.move', { id: deal.id, pipelineId: second.id, stageId: stage(second, 'Live') }), 'moving to the second pipeline');
    const summaries = ok<TimelineOut>(await timeline(owner(), deal.id), 'reading its timeline').entries.map((e) => e.summary);
    expect(summaries.some((s) => s.includes('Live')), JSON.stringify(summaries)).toBe(true);
    expect(summaries.some((s) => /opened/i.test(s) && s.includes('Lead in')), JSON.stringify(summaries)).toBe(true);
    expect(summaries.some((s) => s.includes('Discovery call')), JSON.stringify(summaries)).toBe(true);
  });

  it('regression: an abandoned Opportunity\'s timeline never says it was abandoned', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Greenhouse') });
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'abandoned' }), 'abandoning it');
    const summaries = ok<TimelineOut>(await timeline(owner(), deal.id), 'reading its timeline').entries.map((e) => e.summary);
    expect(summaries.some((s) => /abandoned/i.test(s)), JSON.stringify(summaries)).toBe(true);
  });

  it('shows nothing of a pipeline the caller may not see, on the Opportunity or on its Contact', async () => {
    const p = await pipeline(h, ['Hidden stage one', 'Hidden stage two']);
    const person = await contact(h);
    const deal = await opportunity(h, p, { name: fresh('Hidden timeline'), contactId: person.id });
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Hidden stage two') }), 'moving');
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting the pipeline to Kim');
    const kims = ok<TimelineOut>(await timeline(kim(), deal.id), 'Kim reading it');
    expect(kims.entries.some((e) => e.summary.includes('Hidden stage two'))).toBe(true);
    const own = await timeline(sam(), deal.id);
    expect(code(own), said(own)).toBe('not_found');
    const onContact = ok<TimelineOut>(await timeline(sam(), person.id), "Sam reading the Contact's timeline");
    expect(onContact.entries.filter((e) => e.refId === deal.id || e.summary.includes(deal.name))).toEqual([]);
  });
});

describe("the Sub-account's currency", () => {
  it('a GBP Sub-account adds Opportunities in GBP, totals its board in GBP and refuses USD, one at a time or in bulk', async () => {
    const made = ok<{ id: string; currency: string }>(await rest(h, OWNER, null).call('clients.create', { name: fresh('Thames Joinery'), timeZone: 'Europe/London', country: 'GB', currency: 'GBP' }), 'adding a GBP Sub-account');
    expect(made.currency).toBe('GBP');
    const d = (await h.signedIn(h.world.user(OWNER).email, { subAccountId: made.id })).driver('rest');
    const p = ok<PipelineOut>(await d.call('pipelines.create', { name: 'Fit-outs', stages: [{ name: 'New' }, { name: 'Won' }] }), 'making a pipeline there');
    const person = ok<{ id: string }>(await d.call('contacts.create', { firstName: 'Alfie', email: email('gbp') }), 'adding a Contact there');
    const deal = ok<OpportunityOut>(await d.call('opportunities.create', { name: 'Shopfront', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: person.id, value: { amount: 500 } }), 'adding in GBP');
    expect(deal.value).toEqual({ amountMicros: 500_000_000, currency: 'GBP' });
    const usd = await d.call('opportunities.create', { name: 'Dollars', pipelineId: p.id, stageId: p.stages[0]?.id, contactId: person.id, value: { amount: 500, currency: 'USD' } });
    expect(code(usd), said(usd)).toBe('invalid_input');
    const board = ok<ListOut>(await d.call('opportunities.list', { pipelineId: p.id }), 'the board');
    expect(board.stages?.find((s) => s.stageId === p.stages[0]?.id)?.total).toMatchObject({ amountMicros: 500_000_000, currency: 'GBP' });
    const bulk = await d.call('records.bulk.start', { kind: 'opportunity', selection: { ids: [deal.id] }, action: { type: 'update', field: 'value', value: { amount: 900, currency: 'USD' } } });
    expect(code(bulk), said(bulk)).toBe('invalid_input');
    const edited = await bulkSet(d, [deal.id], 'value', { amount: 900 });
    expect(edited.done).toBe(1);
    expect(ok<OpportunityOut>(await d.call('opportunities.get', { id: deal.id }), 'reading it').value).toEqual({ amountMicros: 900_000_000, currency: 'GBP' });
  });
});

describe('opportunities.report', () => {
  async function sellingPipeline(): Promise<{ p: PipelineOut; deals: OpportunityOut[] }> {
    const p = await pipeline(h, ['New', 'Proposal', 'Negotiation', 'Closing']);
    const add = (value: number) => opportunity(h, p, { value: { amountMicros: value } });
    const deals: OpportunityOut[] = [];
    const a = await add(1_000_000);
    const b = await add(2_000_000);
    ok(await owner().call('opportunities.move', { id: b.id, stageId: stage(p, 'Proposal') }), 'moving B');
    const c = await add(1_234_567);
    ok(await owner().call('opportunities.move', { id: c.id, stageId: stage(p, 'Proposal') }), 'moving C');
    ok(await owner().call('opportunities.move', { id: c.id, stageId: stage(p, 'Negotiation') }), 'moving C on');
    ok(await owner().call('opportunities.status.set', { id: c.id, status: 'lost', lostReason: 'Price' }), 'losing C');
    const d = await add(7_654_321);
    ok(await owner().call('opportunities.status.set', { id: d.id, status: 'lost', lostReason: 'Price' }), 'losing D');
    const e = await add(3_000_000);
    ok(await owner().call('opportunities.status.set', { id: e.id, status: 'lost', lostReason: 'Timing' }), 'losing E');
    const created = (a as unknown as { createdAt: string }).createdAt;
    const f = await add(3_000_000_000);
    ok(await owner().call('opportunities.status.set', { id: f.id, status: 'won', closedOn: dayAfter(created, 4) }), 'winning F');
    const g = await add(1_000_000_000);
    ok(await owner().call('opportunities.status.set', { id: g.id, status: 'won', closedOn: dayAfter(created, 2) }), 'winning G');
    const x = await add(9_000_000);
    ok(await owner().call('opportunities.status.set', { id: x.id, status: 'abandoned' }), 'abandoning X');
    deals.push(a, b, c, d, e, f, g, x);
    return { p, deals };
  }

  it('counts statuses, the win rate of won out of won and lost, reached and moved on by stage, and lost by reason to the micro', async () => {
    const { p } = await sellingPipeline();
    const report = ok<ReportOut>(await owner().call('opportunities.report', { pipelineId: p.id }), 'the report');
    expect(report.total).toBe(8);
    expect(report.statuses).toEqual({ open: 2, won: 2, lost: 3, abandoned: 1 });
    expect(report.winRate).toBeCloseTo(0.4, 10);
    expect(report.stages.map((s) => [s.reached, s.movedOn])).toEqual([
      [8, 4],
      [4, 3],
      [3, 2],
      [2, 2],
    ]);
    const byReason = Object.fromEntries(report.lostReasons.map((r) => [r.reason ?? '', [r.count, r.value.amountMicros]]));
    expect(byReason).toEqual({ Price: [2, 8_888_888], Timing: [1, 3_000_000] });
    expect(report.averageWon).toEqual({ amountMicros: 2_000_000_000, currency: 'USD' });
    expect(report.averageDaysToWin).toBe(3);
  });

  it('counts only what the caller sees: Kim on "assigned to me only" counts her own; Sam, limited out, gets not found', async () => {
    const p = await pipeline(h);
    await opportunity(h, p, { ownerId: userId(h, 'Kim'), status: 'won' });
    await opportunity(h, p, { status: 'won' });
    await opportunity(h, p, { status: 'lost' });
    const all = ok<ReportOut>(await owner().call('opportunities.report', { pipelineId: p.id }), 'the Owner reading it');
    expect({ total: all.total, winRate: all.winRate }).toEqual({ total: 3, winRate: 2 / 3 });
    await asAssigned(h, 'Kim', async () => {
      const hers = ok<ReportOut>(await kim().call('opportunities.report', { pipelineId: p.id }), 'Kim reading it');
      expect({ total: hers.total, statuses: hers.statuses, winRate: hers.winRate }).toEqual({ total: 1, statuses: { open: 0, won: 1, lost: 0, abandoned: 0 }, winRate: 1 });
    });
    ok(await owner().call('pipelines.visibility.set', { id: p.id, userIds: [userId(h, 'Kim')] }), 'limiting it to Kim');
    expect(code(await sam().call('opportunities.report', { pipelineId: p.id }))).toBe('not_found');
  });

  async function addedToday(): Promise<{ total: (range: Record<string, string>) => Promise<number>; day: string }> {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    await opportunity(h, p);
    const day = (deal as unknown as { createdAt: string }).createdAt.slice(0, 10);
    const total = async (range: Record<string, string>) => ok<ReportOut>(await owner().call('opportunities.report', { pipelineId: p.id, ...range }), `the report ${JSON.stringify(range)}`).total;
    return { total, day };
  }

  it('from and to limit it by the day each was added', async () => {
    const { total, day } = await addedToday();
    expect(await total({ from: day })).toBe(2);
    expect(await total({ from: dayAfter(day, 1) })).toBe(0);
    expect(await total({ to: dayAfter(day, -1) })).toBe(0);
    expect(await total({ from: dayAfter(day, -3), to: dayAfter(day, 3) })).toBe(2);
  });

  it('regression: an Opportunity added on the day `to` names is left out of the report', async () => {
    const { total, day } = await addedToday();
    expect(await total({ from: day, to: day })).toBe(2);
    expect(await total({ to: day })).toBe(2);
  });
});

describe('regressions', () => {
  it('a Role hiding the lost reason reads "<name> lost" on the timeline without it, and the report breaks down no lost reasons; the Owner reads both', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Loft conversion'), value: { amount: 800 } });
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'lost', lostReason: 'Timing' }), 'losing it on timing');
    const closing = (list: TimelineOut) => list.entries.filter((e) => e.refId === deal.id && e.field === 'status').map((e) => e.summary);
    expect(closing(ok<TimelineOut>(await timeline(owner(), deal.id), "the Owner's timeline"))).toEqual([`${deal.name} lost: Timing`]);
    const full = ok<ReportOut>(await owner().call('opportunities.report', { pipelineId: p.id }), "the Owner's report");
    expect(full.lostReasons.map((r) => [r.reason, r.count])).toEqual([['Timing', 1]]);
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['lostReason'] }, async () => {
      const hers = ok<TimelineOut>(await timeline(kim(), deal.id), "Kim's timeline");
      expect(closing(hers)).toEqual([`${deal.name} lost`]);
      expect(JSON.stringify(hers)).not.toContain('Timing');
      const report = ok<ReportOut>(await kim().call('opportunities.report', { pipelineId: p.id }), "Kim's report");
      expect({ lost: report.statuses.lost, lostReasons: report.lostReasons }).toEqual({ lost: 1, lostReasons: [] });
    });
  });

  it("filters on the linked Contact's name, first and last; a Role hiding the last name is refused that filter", async () => {
    const p = await pipeline(h);
    const marcus = await contact(h, { firstName: 'Marcus', lastName: 'Bell' });
    const deal = await opportunity(h, p, { contactId: marcus.id, name: fresh('Bell extension') });
    const other = await opportunity(h, p, { contactId: (await contact(h, { firstName: 'Marcia', lastName: 'Bellamy-Stone' })).id });
    await opportunity(h, p, { contactId: (await contact(h, { firstName: 'Ruth', lastName: 'Ashby' })).id });
    const ids = async (d: Driver, filter: Record<string, unknown>) =>
      ok<ListOut>(await d.call('opportunities.list', { filter: { all: [{ field: 'pipelineId', op: 'is', value: p.id }, filter] } }), `listing by ${JSON.stringify(filter)}`).opportunities.map((o) => o.id).sort();
    expect(await ids(owner(), { field: 'linked.contact.name', op: 'is', value: 'Marcus Bell' })).toEqual([deal.id]);
    expect(await ids(owner(), { field: 'linked.contact.name', op: 'contains', value: 'bell' })).toEqual([deal.id, other.id].sort());
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['lastName'] }, async () => {
      const refused = await kim().call('opportunities.list', { filter: { field: 'linked.contact.name', op: 'contains', value: 'bell' } });
      expect(code(refused), said(refused)).toBe('invalid_input');
    });
  });

  async function wonReopenedRevalued(): Promise<{ deal: OpportunityOut; all: TimelineOut }> {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { name: fresh('Patio'), value: { amount: 1000 } });
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning');
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'open' }), 'reopening');
    ok(await owner().call('opportunities.update', { id: deal.id, value: { amount: 2500 } }), 'changing the value');
    return { deal, all: ok<TimelineOut>(await owner().call('records.timeline.list', { recordId: deal.id, limit: 100 }), 'the whole timeline') };
  }

  it('its timeline tells won, reopened and a value change in the order they were made', async () => {
    const { deal, all } = await wonReopenedRevalued();
    const told = all.entries.filter((e) => e.type === 'opportunity' && e.refId === deal.id && (e.field === 'status' || e.field === 'value'));
    const oldestFirst = [...told].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    expect(oldestFirst.map((e) => e.summary), JSON.stringify(told)).toEqual([`${deal.name} won`, `${deal.name} reopened`, expect.stringContaining(`${deal.name} value changed to`)]);
    expect(oldestFirst[2]?.summary).toContain('2,500');
    expect(told.map((e) => e.summary), 'newest first, as the timeline reads').toEqual([...oldestFirst].reverse().map((e) => e.summary));
  });

  it('a smart list of nested groups, read on one stage of the board, gives only its matches there', async () => {
    const p = await pipeline(h, ['New', 'Proposal']);
    const referral = await opportunity(h, p, { name: fresh('Referral small'), source: 'Referral', value: { amount: 500 } });
    const bigAd = await opportunity(h, p, { name: fresh('Ads big'), source: 'Ads', value: { amount: 2000 } });
    await opportunity(h, p, { name: fresh('Ads small'), source: 'Ads', value: { amount: 100 } });
    await opportunity(h, p, { name: fresh('Walk-in'), source: 'Walk-in', value: { amount: 5000 } });
    await opportunity(h, p, { name: fresh('Referral on'), source: 'Referral', value: { amount: 700 }, stageId: stage(p, 'Proposal') });
    const filter = {
      any: [
        {
          all: [
            { field: 'source', op: 'is', value: 'Ads' },
            { field: 'value', op: 'more_than', value: 1_000_000_000 },
          ],
        },
        { field: 'source', op: 'is', value: 'Referral' },
      ],
    };
    const list = ok<{ id: string }>(await owner().call('records.smart-lists.save', { name: fresh('Good leads'), kind: 'opportunity', filter }), 'saving the smart list');
    const read = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id, stageId: stage(p, 'New'), smartListId: list.id }), 'reading the stage through the smart list');
    expect(read.opportunities.map((o) => o.id).sort()).toEqual([referral.id, bigAd.id].sort());
    const whole = ok<ListOut>(await owner().call('opportunities.list', { pipelineId: p.id, smartListId: list.id }), 'reading the board through the smart list');
    expect(whole.opportunities).toHaveLength(3);
  });

  it("a bulk value edit of an Opportunity kept in USD, after the Sub-account's currency became GBP, writes GBP as a single edit does", async () => {
    const made = ok<{ id: string }>(await rest(h, OWNER, null).call('clients.create', { name: fresh('Severn Kitchens'), timeZone: 'Europe/London', country: 'GB', currency: 'USD' }), 'adding a USD Sub-account');
    const d = (await h.signedIn(h.world.user(OWNER).email, { subAccountId: made.id })).driver('rest');
    const p = ok<PipelineOut>(await d.call('pipelines.create', { name: 'Kitchens', stages: [{ name: 'New' }, { name: 'Won' }] }), 'making a pipeline there');
    const add = async (name: string) => {
      const person = ok<{ id: string }>(await d.call('contacts.create', { firstName: name, email: email('severn') }), 'adding a Contact there');
      return ok<OpportunityOut>(await d.call('opportunities.create', { name, pipelineId: p.id, stageId: p.stages[0]?.id, contactId: person.id, value: { amount: 100 } }), 'adding in USD');
    };
    const one = await add('Single edit');
    const many = await add('Bulk edit');
    expect([one.value.currency, many.value.currency]).toEqual(['USD', 'USD']);
    await h.pools.admin.query("UPDATE client_settings SET currency = 'GBP' WHERE sub_account_id = $1", [made.id]);
    const single = ok<OpportunityOut>(await d.call('opportunities.update', { id: one.id, value: { amount: 900 } }), 'a single value edit');
    expect(single.value).toEqual({ amountMicros: 900_000_000, currency: 'GBP' });
    const job = await bulkSet(d, [many.id], 'value', { amount: 900 });
    expect({ done: job.done, failed: job.failed }, JSON.stringify(job.results)).toEqual({ done: 1, failed: 0 });
    expect(ok<OpportunityOut>(await d.call('opportunities.get', { id: many.id }), 'reading it').value).toEqual({ amountMicros: 900_000_000, currency: 'GBP' });
  });
});

describe('opportunities.restore', () => {
  it('brings it back in its stage with its value, and a won one raises the won-revenue figure', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { value: { amount: 750 } });
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }), 'moving');
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning');
    ok(await owner().call('opportunities.delete', { id: deal.id }), 'deleting');
    const back = ok<OpportunityOut>(await owner().call('opportunities.restore', { id: deal.id }), 'restoring');
    expect({ stageId: back.stageId, value: back.value, status: back.status, deletedAt: back.deletedAt }).toEqual({
      stageId: stage(p, 'Proposal'),
      value: { amountMicros: 750_000_000, currency: 'USD' },
      status: 'won',
      deletedAt: null,
    });
    expect(await eventTypes(h, await entryAbout(h, 'opportunities.restore', deal.id))).toContain('opportunities.won-revenue');
  });

  it('restoring an open one where its Contact has another open one is refused while several open are not allowed, and allowed once they are', async () => {
    const p = await pipeline(h);
    const person = await contact(h);
    const first = await opportunity(h, p, { contactId: person.id });
    ok(await owner().call('opportunities.delete', { id: first.id }), 'deleting the first');
    await opportunity(h, p, { contactId: person.id });
    const refused = await owner().call('opportunities.restore', { id: first.id });
    expect(code(refused), said(refused)).toBe('invalid_input');
    expect((await storedOpportunity(h, first.id))?.deleted_at, 'still in the trash').not.toBeNull();
    ok(await owner().call('opportunities.settings.update', { severalOpen: true }), 'allowing several open');
    try {
      ok(await owner().call('opportunities.restore', { id: first.id }), 'restoring once several are allowed');
      expect(await openOf(h, person.id, p.id)).toHaveLength(2);
    } finally {
      ok(await owner().call('opportunities.settings.update', { severalOpen: false }), 'one open per Contact again');
    }
  });
});
