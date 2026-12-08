// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import {
  OWNER,
  asAssigned,
  code,
  contact,
  entryAbout,
  fresh,
  newestEntry,
  ok,
  opportunity,
  pipeline,
  project,
  rest,
  said,
  stage,
  task,
  undo,
  userId,
  type OpportunityOut,
  type PipelineOut,
} from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, bootRecords, drain, job, type RoleSpec } from './attack-records.ts';
import { download } from './attack-contacts.ts';
import { csvCells } from './attack-reporting.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = () => rest(h);
const kim = () => rest(h, 'Kim');
const sam = () => rest(h, 'Sam');
const birch = () => rest(h, OWNER, 'Birch');

const DEALS: RoleSpec = { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS, notes: STAFF_ACTIONS, tasks: STAFF_ACTIONS } };

const DATES = ['stageEnteredAt', 'statusChangedAt', 'updatedAt'] as const;

interface Dated extends OpportunityOut {
  stageEnteredAt: string;
  statusChangedAt?: string;
  updatedAt: string;
  expectedCloseDate: string | null;
  fields: Record<string, unknown>;
}

interface ListOut {
  opportunities: Dated[];
  count: number;
  cardFields?: string[];
}

interface LinkOut {
  id: string;
  opportunityId: string;
  contactId: string;
  labelId: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (at: string | undefined) => (at === undefined ? Number.NaN : Date.parse(at));
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const DB_SLACK = 1_500;

function driversOf(who: string, subAccount = 'Acme'): Driver[] {
  return [...h.as(who, { subAccount }).drivers, h.assistant(who, { subAccount }).driver('mcp')];
}

function surface(who: string, s: 'rest' | 'cli' | 'mcp'): Driver {
  return s === 'mcp' ? h.assistant(who, { subAccount: 'Acme' }).driver('mcp') : h.as(who, { subAccount: 'Acme' }).driver(s);
}

async function dated(id: string, d: Driver = owner()): Promise<Dated> {
  return ok<Dated>(await d.call('opportunities.get', { id }), `reading ${id}`);
}

async function list(d: Driver, input: Record<string, unknown>, label = 'listing'): Promise<ListOut> {
  return ok<ListOut>(await d.call('opportunities.list', input), `${label} ${JSON.stringify(input)}`);
}

const inPipeline = (p: PipelineOut, condition?: Record<string, unknown>) => (condition ? { all: [{ field: 'pipelineId', op: 'is', value: p.id }, condition] } : { field: 'pipelineId', op: 'is', value: p.id });

async function timed(call: () => Promise<Outcome>): Promise<{ outcome: Outcome; from: number; to: number }> {
  const from = Date.now();
  const outcome = await call();
  return { outcome, from, to: Date.now() };
}

async function backdate(id: string, days: number): Promise<void> {
  await h.pools.admin.query(
    `UPDATE opportunities SET stage_entered_at = now() - make_interval(days => $2), status_changed_at = now() - make_interval(days => $2), updated_at = now() - make_interval(days => $2) WHERE id = $1`,
    [id, days],
  );
}

async function linkedContacts(dealId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ id: string }>(
    `SELECT DISTINCT c.id FROM record_links l
     JOIN records c ON c.sub_account_id = l.sub_account_id AND c.id = CASE WHEN l.from_id = $1 THEN l.to_id ELSE l.from_id END AND c.kind = 'contact' AND c.deleted_at IS NULL
     JOIN opportunities o ON o.id = $1
     WHERE (l.from_id = $1 OR l.to_id = $1) AND l.deleted_at IS NULL AND c.id IS DISTINCT FROM o.contact_id ORDER BY c.id`,
    [dealId],
  );
  return rows.map((r) => r.id);
}

async function linkRows(dealId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM record_links WHERE from_id = $1 OR to_id = $1', [dealId]);
  return Number(rows[0]?.n ?? 0);
}

async function entries(action: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE action = $1', [action]);
  return Number(rows[0]?.n ?? 0);
}

async function addContact(d: Driver, dealId: string, contactId: string): Promise<LinkOut> {
  return ok<LinkOut>(await d.call('opportunities.contacts.add', { id: dealId, contactId }), `adding the Contact ${contactId} to ${dealId}`);
}

async function contacts(n: number, input: Record<string, unknown> = {}): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push((await contact(h, { firstName: fresh('Buyer'), ...input })).id);
  return out;
}

async function linkedSeen(d: Driver, dealId: string): Promise<string[]> {
  const listed = ok<{ links: { id: string; other: { id: string; kind: string } }[] }>(await d.call('records.links.list', { recordId: dealId }), 'listing links');
  return listed.links.filter((l) => l.other.kind === 'contact').map((l) => l.other.id);
}

describe('statusChangedAt', () => {
  it('starts as when it was added; a win over the CLI, a loss over MCP and a reopen over REST each set it to the call\'s time; a stage move, a value edit, a kept repeat and a new close date do not', async () => {
    const p = await pipeline(h);
    const deal = (await opportunity(h, p)) as Dated;
    expect(deal.statusChangedAt).toBe(deal.stageEnteredAt);

    await sleep(20);
    const won = await timed(() => surface(OWNER, 'cli').call('opportunities.status.set', { id: deal.id, status: 'won' }));
    const afterWin = await dated(deal.id);
    expect(code(won.outcome), said(won.outcome)).toBe('ok');
    expect(ms(afterWin.statusChangedAt)).toBeGreaterThanOrEqual(won.from);
    expect(ms(afterWin.statusChangedAt)).toBeLessThanOrEqual(won.to);
    expect(ms(afterWin.updatedAt)).toBeGreaterThan(ms(deal.updatedAt));

    await sleep(20);
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }), 'moving it');
    const moved = await dated(deal.id);
    expect(moved.statusChangedAt).toBe(afterWin.statusChangedAt);
    expect(ms(moved.stageEnteredAt)).toBeGreaterThan(ms(afterWin.stageEnteredAt));
    expect(ms(moved.updatedAt)).toBeGreaterThan(ms(afterWin.updatedAt));

    await sleep(20);
    ok(await owner().call('opportunities.update', { id: deal.id, value: { amountMicros: 12_000_000 } }), 'editing its value');
    const edited = await dated(deal.id);
    expect(edited.statusChangedAt).toBe(afterWin.statusChangedAt);
    expect(ms(edited.updatedAt)).toBeGreaterThan(ms(moved.updatedAt));

    await sleep(20);
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning it again');
    const repeated = await dated(deal.id);
    expect({ at: repeated.statusChangedAt, updated: repeated.updatedAt, version: repeated.version }).toEqual({ at: afterWin.statusChangedAt, updated: edited.updatedAt, version: edited.version });

    await sleep(20);
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won', closedOn: day(-3) }), 'giving it another close date');
    const redated = await dated(deal.id);
    expect(redated.closedOn).toBe(day(-3));
    expect(redated.statusChangedAt).toBe(afterWin.statusChangedAt);
    expect(ms(redated.updatedAt)).toBeGreaterThan(ms(edited.updatedAt));

    await sleep(20);
    const lost = await timed(() => surface(OWNER, 'mcp').call('opportunities.status.set', { id: deal.id, status: 'lost' }));
    expect(code(lost.outcome), said(lost.outcome)).toBe('ok');
    const afterLoss = await dated(deal.id);
    expect(ms(afterLoss.statusChangedAt)).toBeGreaterThanOrEqual(lost.from);
    expect(ms(afterLoss.statusChangedAt)).toBeLessThanOrEqual(lost.to);

    await sleep(20);
    const reopened = await timed(() => owner().call('opportunities.status.set', { id: deal.id, status: 'open' }));
    expect(code(reopened.outcome), said(reopened.outcome)).toBe('ok');
    const afterReopen = await dated(deal.id);
    expect(afterReopen.status).toBe('open');
    expect(ms(afterReopen.statusChangedAt)).toBeGreaterThanOrEqual(reopened.from);
    expect(ms(afterReopen.statusChangedAt)).toBeLessThanOrEqual(reopened.to);
    expect((reopened.outcome as { data: Dated }).data.statusChangedAt).toBe(afterReopen.statusChangedAt);
  });

  it('a bulk status change sets it for each Opportunity it changes, and leaves one already won as it was', async () => {
    const p = await pipeline(h);
    const a = await opportunity(h, p);
    const b = await opportunity(h, p);
    const c = await opportunity(h, p);
    ok(await owner().call('opportunities.status.set', { id: c.id, status: 'won' }), 'winning one first');
    const wonBefore = await dated(c.id);
    await sleep(20);
    const from = Date.now();
    const started = ok<{ id: string }>(
      await owner().call('records.bulk.start', { kind: 'opportunity', selection: { ids: [a.id, b.id, c.id] }, action: { type: 'update', field: 'status', value: { status: 'won' } } }),
      'starting the bulk win',
    );
    await drain(h);
    const to = Date.now();
    const done = await job(owner(), started.id);
    expect(done.status, JSON.stringify(done)).toBe('finished');
    for (const id of [a.id, b.id]) {
      const now = await dated(id);
      expect(now.status).toBe('won');
      expect(ms(now.statusChangedAt), id).toBeGreaterThanOrEqual(from);
      expect(ms(now.statusChangedAt), id).toBeLessThanOrEqual(to);
    }
    expect((await dated(c.id)).statusChangedAt).toBe(wonBefore.statusChangedAt);
  });

  it('undo of a win moves it on to the time of the undo (the database\'s clock), never back to before the win', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning');
    const won = await dated(deal.id);
    await sleep(50);
    const entry = await entryAbout(h, 'opportunities.status.set', deal.id);
    const undone = await timed(() => undo(owner(), entry));
    expect(code(undone.outcome), said(undone.outcome)).toBe('ok');
    const after = await dated(deal.id);
    expect(after.status).toBe('open');
    expect(ms(after.statusChangedAt)).toBeGreaterThan(ms(won.statusChangedAt));
    expect(ms(after.statusChangedAt)).toBeGreaterThanOrEqual(undone.from - DB_SLACK);
    expect(ms(after.statusChangedAt)).toBeLessThanOrEqual(undone.to + DB_SLACK);
  });
});

describe('updatedAt', () => {
  it('tags over MCP, an owner change over the CLI, the trash and a restore each move it; a note and an additional Contact, which bump no version, leave it', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const updatedAt = async () => {
      const { rows } = await h.pools.admin.query<{ updated_at: Date }>('SELECT updated_at FROM opportunities WHERE id = $1', [deal.id]);
      return rows[0]?.updated_at.toISOString() ?? '';
    };
    let last = await updatedAt();
    expect(last).toBe((await dated(deal.id)).updatedAt);
    const steps: [string, () => Promise<Outcome>][] = [
      ['tagging', () => surface(OWNER, 'mcp').call('records.tags.add', { recordId: deal.id, tags: [fresh('hot')] })],
      ['an owner change', () => surface(OWNER, 'cli').call('records.owner.set', { recordId: deal.id, ownerId: userId(h, 'Sam') })],
      ['the trash', () => owner().call('opportunities.delete', { id: deal.id })],
      ['a restore', () => owner().call('opportunities.restore', { id: deal.id })],
    ];
    for (const [what, step] of steps) {
      await sleep(20);
      const { outcome, from, to } = await timed(step);
      expect(code(outcome), `${what}: ${said(outcome)}`).toBe('ok');
      const now = await updatedAt();
      expect(ms(now), what).toBeGreaterThan(ms(last));
      expect(ms(now), what).toBeGreaterThanOrEqual(from - DB_SLACK);
      expect(ms(now), what).toBeLessThanOrEqual(to + DB_SLACK);
      last = now;
    }
    await sleep(20);
    ok(await owner().call('records.notes.create', { recordIds: [deal.id], body: 'Called them back.' }), 'adding a note');
    await addContact(owner(), deal.id, (await contact(h)).id);
    expect((await dated(deal.id)).updatedAt).toBe(last);
  });
});

describe('the three dates as filters, sorts, columns and smart lists', () => {
  async function threeAges(): Promise<{ p: PipelineOut; old: string; mid: string; recent: string }> {
    const p = await pipeline(h);
    const old = (await opportunity(h, p, { name: fresh('Old deal') })).id;
    const mid = (await opportunity(h, p, { name: fresh('Mid deal') })).id;
    const recent = (await opportunity(h, p, { name: fresh('Recent deal') })).id;
    await backdate(old, 40);
    await backdate(mid, 20);
    return { p, old, mid, recent };
  }

  it('filter in the last days, before, after and between on each date, and sort both ways, as a list column too', async () => {
    const { p, old, mid, recent } = await threeAges();
    const ids = async (d: Driver, filter: Record<string, unknown>, sort?: { field: string; direction: 'asc' | 'desc' }[]) =>
      (await list(d, { filter: inPipeline(p, filter), ...(sort ? { sort } : {}) })).opportunities.map((o) => o.id);
    const sorted = (xs: string[]) => [...xs].sort();
    for (const field of DATES) {
      const d = owner();
      expect(sorted(await ids(d, { field, op: 'in_last_days', value: 7 })), `${field} in the last 7 days`).toEqual([recent]);
      expect(sorted(await ids(d, { field, op: 'in_last_days', value: 30 })), `${field} in the last 30 days`).toEqual(sorted([mid, recent]));
      expect(await ids(d, { field, op: 'before', value: day(-30) }), `${field} before`).toEqual([old]);
      expect(sorted(await ids(d, { field, op: 'after', value: day(-30) })), `${field} after`).toEqual(sorted([mid, recent]));
      expect(sorted(await ids(d, { field, op: 'between', value: [day(-45), day(-10)] })), `${field} between`).toEqual(sorted([old, mid]));
      const all = { field: 'pipelineId', op: 'is', value: p.id };
      expect((await list(d, { filter: all, sort: [{ field, direction: 'asc' }] })).opportunities.map((o) => o.id), `${field} ascending`).toEqual([old, mid, recent]);
      expect((await list(d, { filter: all, sort: [{ field, direction: 'desc' }] })).opportunities.map((o) => o.id), `${field} descending`).toEqual([recent, mid, old]);
    }
    for (const d of driversOf(OWNER)) {
      const listed = await list(d, { filter: inPipeline(p, { field: 'statusChangedAt', op: 'in_last_days', value: 30 }), sort: [{ field: 'updatedAt', direction: 'desc' }], columns: [...DATES] });
      expect(listed.opportunities.map((o) => o.id), d.surface).toEqual([recent, mid]);
      for (const o of listed.opportunities) for (const field of DATES) expect(o.fields[field], `${d.surface} ${field}`).toBe(o[field]);
    }
  });

  it('a smart list on the last status change lists what changed status lately, and follows a win', async () => {
    const { p, mid, recent } = await threeAges();
    const saved = ok<{ id: string }>(
      await owner().call('records.smart-lists.save', {
        name: fresh('Changed status this week'),
        kind: 'opportunity',
        filter: inPipeline(p, { field: 'statusChangedAt', op: 'in_last_days', value: 7 }),
        columns: ['statusChangedAt'],
        sort: [{ field: 'statusChangedAt', direction: 'desc' }],
      }),
      'saving the smart list',
    );
    expect((await list(owner(), { smartListId: saved.id })).opportunities.map((o) => o.id)).toEqual([recent]);
    await sleep(20);
    ok(await owner().call('opportunities.status.set', { id: mid, status: 'won' }), 'winning the 20-day-old one');
    const now = await list(owner(), { smartListId: saved.id });
    expect(now.opportunities.map((o) => o.id)).toEqual([mid, recent]);
    expect(now.opportunities[0]?.fields['statusChangedAt']).toBe(now.opportunities[0]?.statusChangedAt);
  });
});

describe('the three dates in an export', () => {
  it('the Owner exports stageEnteredAt, statusChangedAt and updatedAt with the values the Opportunity answers', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    ok(await owner().call('opportunities.move', { id: deal.id, stageId: stage(p, 'Proposal') }), 'moving it');
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning it');
    const other = await opportunity(h, p);
    const done = ok<{ count: number; fileId: string | null }>(
      await owner().call('opportunities.export.start', { selection: { ids: [deal.id, other.id] }, columns: ['name', ...DATES] }),
      'exporting the dates',
    );
    expect(done.count).toBe(2);
    const rows = (await download(h, owner(), done.fileId ?? ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => csvCells(`${line}\n`));
    expect(rows[0]).toEqual(['name', ...DATES]);
    for (const id of [deal.id, other.id]) {
      const now = await dated(id);
      expect(rows.find((r) => r[0] === now.name), now.name).toEqual([now.name, now.stageEnteredAt, now.statusChangedAt, now.updatedAt]);
    }
  });
});

describe('a Role that hides closedOn', () => {
  const HIDES_CLOSE: RoleSpec = { ...DEALS, hiddenFields: ['closedOn'] };
  const leaks = (value: unknown) => JSON.stringify(value).includes('statusChangedAt');

  it('gets no statusChangedAt from get, the list, the board, a status change or an edit, on every surface, and keeps updatedAt', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning it');
    await asRole(h, 'Kim', HIDES_CLOSE, async () => {
      for (const d of driversOf('Kim')) {
        const got = ok<Dated>(await d.call('opportunities.get', { id: deal.id }), `Kim reading over ${d.surface}`);
        expect({ leak: leaks(got), closedOn: got.closedOn ?? null, updated: typeof got.updatedAt }, d.surface).toEqual({ leak: false, closedOn: null, updated: 'string' });
        const listed = await list(d, { filter: inPipeline(p) });
        expect(leaks(listed), `the list over ${d.surface}`).toBe(false);
        expect(listed.opportunities.map((o) => o.id)).toEqual([deal.id]);
        const board = await list(d, { pipelineId: p.id });
        expect(leaks(board), `the board over ${d.surface}`).toBe(false);
      }
      const reopened = await kim().call('opportunities.status.set', { id: deal.id, status: 'open' });
      expect(code(reopened), said(reopened)).toBe('ok');
      expect(leaks(reopened)).toBe(false);
      const renamed = await kim().call('opportunities.update', { id: deal.id, name: fresh('Renamed') });
      expect(code(renamed), said(renamed)).toBe('ok');
      expect(leaks(renamed)).toBe(false);
    });
  });

  it('is refused it as a filter, a sort, a column or an export column, and a smart list on it shared by the Owner shows nothing', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const shared = ok<{ id: string }>(
      await owner().call('records.smart-lists.save', {
        name: fresh('Recently closed'),
        kind: 'opportunity',
        filter: inPipeline(p, { field: 'statusChangedAt', op: 'in_last_days', value: 7 }),
        columns: ['statusChangedAt'],
        sort: [{ field: 'statusChangedAt', direction: 'desc' }],
      }),
      'saving a smart list on it',
    );
    ok(await owner().call('records.smart-lists.share', { id: shared.id, userIds: [userId(h, 'Kim')], wholeSubAccount: false }), 'sharing it with Kim');
    expect((await list(owner(), { smartListId: shared.id })).opportunities.map((o) => o.id)).toEqual([deal.id]);
    await asRole(h, 'Kim', HIDES_CLOSE, async () => {
      for (const d of driversOf('Kim')) {
        for (const [what, input] of [
          ['a filter', { filter: inPipeline(p, { field: 'statusChangedAt', op: 'in_last_days', value: 7 }) }],
          ['a sort', { filter: inPipeline(p), sort: [{ field: 'statusChangedAt', direction: 'desc' }] }],
          ['a column', { filter: inPipeline(p), columns: ['statusChangedAt'] }],
        ] as const) {
          const outcome = await d.call('opportunities.list', input);
          expect(code(outcome), `${what} over ${d.surface}: ${said(outcome)}`).toBe('invalid_input');
        }
      }
      expect((await list(kim(), { filter: inPipeline(p, { field: 'updatedAt', op: 'in_last_days', value: 7 }), sort: [{ field: 'stageEnteredAt', direction: 'asc' }] })).count).toBe(1);
      for (const column of ['statusChangedAt', 'closedOn']) {
        const exported = await kim().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name', column] });
        expect(code(exported), `${column}: ${said(exported)}`).toBe('invalid_input');
      }
      const others = ok<{ count: number; fileId: string | null }>(await kim().call('opportunities.export.start', { selection: { ids: [deal.id] }, columns: ['name', 'stageEnteredAt', 'updatedAt'] }), 'Kim exporting the other two dates');
      expect(others.count).toBe(1);
      expect(await download(h, kim(), others.fileId ?? '')).not.toContain('statusChangedAt');
      const viaList = await list(kim(), { smartListId: shared.id });
      expect({ ids: viaList.opportunities.map((o) => o.id), leak: leaks(viaList) }).toEqual({ ids: [], leak: false });
    });
  });

  it('regression: opportunities.board.cards.set offers and takes statusChangedAt (and closedOn itself) for a Role that hides closedOn', async () => {
    const outcome = await asRole(h, 'Kim', HIDES_CLOSE, async () => {
      try {
        const setStatus = await kim().call('opportunities.board.cards.set', { fields: ['statusChangedAt'] });
        const setClosed = await kim().call('opportunities.board.cards.set', { fields: ['closedOn'] });
        const none = await kim().call('opportunities.board.cards.set', { fields: [] });
        const offered = none.ok ? (none.data as { offered: string[] }).offered : ['(no answer)'];
        return { setStatus: code(setStatus), setClosed: code(setClosed), offered: offered.filter((f) => f === 'statusChangedAt' || f === 'closedOn'), stillOffered: offered.includes('stageEnteredAt') && offered.includes('updatedAt') };
      } finally {
        await kim().call('opportunities.board.cards.set', { fields: [] });
      }
    });
    expect(outcome).toEqual({ setStatus: 'invalid_input', setClosed: 'invalid_input', offered: [], stillOffered: true });
  });

  it('card fields chosen before the Role hid closedOn show neither date on the board, on any surface', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning it');
    try {
      await asRole(h, 'Kim', DEALS, async () => {
        ok(await kim().call('opportunities.board.cards.set', { fields: ['statusChangedAt', 'closedOn', 'value'] }), 'Kim choosing both dates as card fields');
      });
      await asRole(h, 'Kim', HIDES_CLOSE, async () => {
        for (const d of driversOf('Kim')) {
          const board = await list(d, { pipelineId: p.id });
          expect(board.opportunities.map((o) => o.id), d.surface).toEqual([deal.id]);
          expect({ leak: leaks(board), cardFields: board.cardFields, closedOn: board.opportunities[0]?.closedOn ?? null }, d.surface).toEqual({ leak: false, cardFields: ['value'], closedOn: null });
        }
      });
    } finally {
      await asRole(h, 'Kim', DEALS, async () => {
        await kim().call('opportunities.board.cards.set', { fields: [] });
      });
    }
  });

  it('a Role that hides nothing gets it on get and the list, and filters by it', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    ok(await owner().call('opportunities.status.set', { id: deal.id, status: 'won' }), 'winning it');
    const seen = await dated(deal.id);
    await asRole(h, 'Kim', DEALS, async () => {
      expect((await dated(deal.id, kim())).statusChangedAt).toBe(seen.statusChangedAt);
      const listed = await list(kim(), { filter: inPipeline(p, { field: 'statusChangedAt', op: 'in_last_days', value: 1 }), columns: ['statusChangedAt'] });
      expect(listed.opportunities.map((o) => [o.id, o.statusChangedAt, o.fields['statusChangedAt']])).toEqual([[deal.id, seen.statusChangedAt, seen.statusChangedAt]]);
    });
  });
});

describe("another Sub-account's dates", () => {
  it("never bring Acme's Opportunities into Birch's filters or sorts on the three dates, on any surface", async () => {
    const p = await pipeline(h);
    const acme = [(await opportunity(h, p)).id, (await opportunity(h, p)).id];
    ok(await owner().call('opportunities.status.set', { id: acme[0], status: 'won' }), 'winning one in Acme');
    await opportunity(h, await pipeline(h, ['New'], 'Birch'), {}, birch());
    const acmeId = h.world.subAccount('Acme').id;
    for (const d of driversOf(OWNER, 'Birch')) {
      for (const field of DATES) {
        const listed = await list(d, { filter: { field, op: 'in_last_days', value: 3650 }, sort: [{ field, direction: 'desc' }], limit: 500 });
        expect(listed.opportunities.length, `${field} over ${d.surface}`).toBeGreaterThan(0);
        const { rows } = await h.pools.admin.query<{ id: string }>('SELECT id FROM opportunities WHERE id = ANY ($1::uuid[]) AND sub_account_id = $2', [listed.opportunities.map((o) => o.id), acmeId]);
        expect(rows, `${field} over ${d.surface}`).toEqual([]);
      }
      const byPipeline = await d.call('opportunities.list', { filter: inPipeline(p, { field: 'statusChangedAt', op: 'in_last_days', value: 30 }) });
      expect(byPipeline.ok ? (byPipeline.data as ListOut).opportunities.map((o) => o.id) : [], `Acme's pipeline over ${d.surface}: ${said(byPipeline)}`).toEqual([]);
    }
  });
});

describe('opportunities.contacts.add', () => {
  it('adds up to 10 (over every surface), refuses the 11th saying so, and takes another once one is removed', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const people = await contacts(11);
    const drivers = driversOf(OWNER);
    const links: LinkOut[] = [];
    for (const [i, id] of people.slice(0, 10).entries()) links.push(await addContact(drivers[i % drivers.length] ?? owner(), deal.id, id));
    expect(await linkedContacts(deal.id)).toEqual([...people.slice(0, 10)].sort());
    expect((await linkedSeen(owner(), deal.id)).sort()).toEqual([...people.slice(0, 10)].sort());
    const eleventh = await owner().call('opportunities.contacts.add', { id: deal.id, contactId: people[10] });
    expect(code(eleventh), said(eleventh)).toBe('invalid_input');
    expect(eleventh.ok ? '' : eleventh.error.message).toMatch(/10 additional Contacts/);
    expect(eleventh.ok ? [] : (eleventh.error.fields ?? []).map((f) => f.path)).toContain('contactId');
    expect((await linkedContacts(deal.id)).length).toBe(10);
    ok(await owner().call('records.links.remove', { id: links[0]?.id }), 'removing one');
    await addContact(owner(), deal.id, people[10] ?? '');
    expect(await linkedContacts(deal.id)).toEqual([...people.slice(1)].sort());
  });

  it('refuses the primary Contact and a Record that is no Contact, and keeps a Contact already linked with no new link or entry', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const primary = await owner().call('opportunities.contacts.add', { id: deal.id, contactId: deal.contactId });
    expect(code(primary), said(primary)).toBe('invalid_input');
    const other = await opportunity(h, p);
    const notContact = await owner().call('opportunities.contacts.add', { id: deal.id, contactId: other.id });
    expect(code(notContact), said(notContact)).toBe('invalid_input');
    expect(await linkRows(deal.id)).toBe(0);
    const person = (await contact(h)).id;
    const first = await addContact(owner(), deal.id, person);
    const rowsBefore = await linkRows(deal.id);
    const logged = await entries('opportunities.contacts.add');
    for (const d of driversOf(OWNER)) {
      const again = await addContact(d, deal.id, person);
      expect(again, d.surface).toEqual(first);
    }
    expect({ rows: await linkRows(deal.id), entries: await entries('opportunities.contacts.add') }).toEqual({ rows: rowsBefore, entries: logged });
  });

  it('a Contact or an Opportunity of another Sub-account answers not_found, and nothing is linked', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const birchContact = (await contact(h, {}, birch())).id;
    for (const d of driversOf(OWNER)) {
      const outcome = await d.call('opportunities.contacts.add', { id: deal.id, contactId: birchContact });
      expect(code(outcome), `${d.surface}: ${said(outcome)}`).toBe('not_found');
    }
    for (const d of driversOf(OWNER, 'Birch')) {
      const outcome = await d.call('opportunities.contacts.add', { id: deal.id, contactId: birchContact });
      expect(code(outcome), `from Birch over ${d.surface}: ${said(outcome)}`).toBe('not_found');
    }
    expect(await linkRows(deal.id)).toBe(0);
  });

  it('needs edit in both Opportunities and Contacts', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const person = (await contact(h)).id;
    for (const rights of [
      { opportunities: STAFF_ACTIONS, contacts: ['view'] },
      { opportunities: ['view'], contacts: STAFF_ACTIONS },
    ] as const) {
      await asRole(h, 'Kim', { rights }, async () => {
        const outcome = await kim().call('opportunities.contacts.add', { id: deal.id, contactId: person });
        expect(code(outcome), `${JSON.stringify(rights)}: ${said(outcome)}`).toBe('forbidden');
      });
    }
    expect(await linkRows(deal.id)).toBe(0);
    await asRole(h, 'Kim', { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS } }, async () => {
      await addContact(kim(), deal.id, person);
    });
    expect(await linkedContacts(deal.id)).toEqual([person]);
  });

  it('under "assigned to me only" a hidden Contact answers as one that does not exist, linked or not, and the cap counts hidden ones without naming them', async () => {
    const kimId = userId(h, 'Kim');
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { ownerId: kimId });
    const [mine, mineToo] = await contacts(2, { ownerId: kimId });
    const hidden = await contacts(9);
    const unlinked = (await contact(h, { firstName: fresh('Unseen') })).id;
    await addContact(owner(), deal.id, hidden[0] ?? '');
    await asAssigned(h, 'Kim', async () => {
      const answers: string[] = [];
      for (const id of [hidden[0], unlinked, newId()]) {
        const outcome = await kim().call('opportunities.contacts.add', { id: deal.id, contactId: id });
        expect(code(outcome), said(outcome)).toBe('not_found');
        answers.push(outcome.ok ? '' : `${outcome.error.code} ${outcome.error.message}`);
      }
      expect(new Set(answers).size, JSON.stringify(answers)).toBe(1);
      await addContact(kim(), deal.id, mine ?? '');
      expect(await linkedSeen(kim(), deal.id)).toEqual([mine]);
    });
    for (const id of hidden.slice(1)) await addContact(owner(), deal.id, id);
    expect((await linkedContacts(deal.id)).length).toBe(10);
    await asAssigned(h, 'Kim', async () => {
      const full = await kim().call('opportunities.contacts.add', { id: deal.id, contactId: mineToo });
      expect(code(full), said(full)).toBe('invalid_input');
      const text = JSON.stringify(full);
      expect(hidden.filter((id) => text.includes(id))).toEqual([]);
      expect(await linkedSeen(kim(), deal.id)).toEqual([mine]);
    });
  });

  it('undo of an add takes the link off', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const person = (await contact(h)).id;
    await addContact(owner(), deal.id, person);
    const undone = ok<{ conflicts: unknown[] }>(await undo(owner(), await newestEntry(h, 'opportunities.contacts.add')), 'undoing the add');
    expect(undone.conflicts).toEqual([]);
    expect(await linkedContacts(deal.id)).toEqual([]);
    expect(await linkedSeen(owner(), deal.id)).toEqual([]);
  });

  it('two adds at once with 9 linked end at 10, not 11', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const people = await contacts(11);
    for (const id of people.slice(0, 9)) await addContact(owner(), deal.id, id);
    const [a, b] = await Promise.all([
      owner().call('opportunities.contacts.add', { id: deal.id, contactId: people[9] }),
      rest(h, 'Acme Admin').call('opportunities.contacts.add', { id: deal.id, contactId: people[10] }),
    ]);
    expect([code(a), code(b)].sort(), `${said(a)} / ${said(b)}`).toEqual(['invalid_input', 'ok']);
    expect((await linkedContacts(deal.id)).length).toBe(10);
  });

  it('records.links.add, the shared link tool, may link an 11th Contact past the picker\'s cap; the picker then still refuses', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const people = await contacts(11);
    const links: LinkOut[] = [];
    for (const id of people.slice(0, 10)) links.push(await addContact(owner(), deal.id, id));
    const labelId = links[0]?.labelId;
    const outcome = await owner().call('records.links.add', { fromId: people[10], toId: deal.id, labelId });
    expect({ linked: (await linkedContacts(deal.id)).length, outcome: code(outcome) }, said(outcome)).toEqual({ linked: 11, outcome: 'ok' });
    const twelfth = await owner().call('opportunities.contacts.add', { id: deal.id, contactId: (await contact(h)).id });
    expect(code(twelfth), said(twelfth)).toBe('invalid_input');
    expect((await linkedContacts(deal.id)).length).toBe(11);
  });

  it('undo of a removal brings the link back even past the picker\'s cap of 10', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const people = await contacts(11);
    const links: LinkOut[] = [];
    for (const id of people.slice(0, 10)) links.push(await addContact(owner(), deal.id, id));
    ok(await owner().call('records.links.remove', { id: links[0]?.id }), 'removing one');
    const removal = await newestEntry(h, 'records.links.remove');
    await addContact(owner(), deal.id, people[10] ?? '');
    const undone = await undo(owner(), removal);
    expect({ outcome: code(undone), linked: (await linkedContacts(deal.id)).length }, said(undone)).toEqual({ outcome: 'ok', linked: 11 });
  });
});

describe('taskCount and noteCount', () => {
  const COUNTS = ['taskCount', 'noteCount'] as const;
  const countsOf = (l: ListOut) => Object.fromEntries(l.opportunities.map((o) => [o.id, { taskCount: o.fields['taskCount'], noteCount: o.fields['noteCount'] }]));

  it('count open Tasks only and live notes, one Task or note naming two Opportunities counting for each, the same for the Owner, an Admin and every surface', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    const other = await opportunity(h, p);
    await task(h, { recordIds: [deal.id] });
    await task(h, { recordIds: [deal.id, other.id] });
    const finished = await task(h, { recordIds: [deal.id] });
    ok(await owner().call('tasks.complete', { id: finished.id }), 'completing one');
    const trashed = await task(h, { recordIds: [deal.id, other.id] });
    ok(await owner().call('tasks.delete', { id: trashed.id }), 'trashing one');
    ok(await owner().call('records.notes.create', { recordIds: [deal.id], body: 'First call.' }), 'a note');
    ok(await owner().call('records.notes.create', { recordIds: [deal.id, other.id], body: 'Both of them.' }), 'a note on both');
    const gone = ok<{ id: string }>(await owner().call('records.notes.create', { recordIds: [deal.id], body: 'Wrong one.' }), 'a note to delete');
    ok(await owner().call('records.notes.delete', { id: gone.id }), 'deleting the note');
    const expected = { [deal.id]: { taskCount: 2, noteCount: 2 }, [other.id]: { taskCount: 1, noteCount: 1 } };
    for (const d of [...driversOf(OWNER), rest(h, 'Acme Admin')]) {
      expect(countsOf(await list(d, { filter: inPipeline(p), columns: [...COUNTS] })), d.surface).toEqual(expected);
    }
  });

  it('Kim under "assigned to me only" counts only the Tasks she sees, and her notes as her timeline has them; a private Project\'s Task is not counted for a non-member', async () => {
    const kimId = userId(h, 'Kim');
    const p = await pipeline(h);
    const deal = await opportunity(h, p, { ownerId: kimId });
    await task(h, { recordIds: [deal.id], assigneeIds: [kimId] });
    await task(h, { recordIds: [deal.id], assigneeIds: [userId(h, 'Sam')] });
    await task(h, { recordIds: [deal.id] });
    ok(await owner().call('records.notes.create', { recordIds: [deal.id], body: 'Her note.' }), 'a note');
    expect(countsOf(await list(owner(), { filter: inPipeline(p), columns: [...COUNTS] }))[deal.id]).toEqual({ taskCount: 3, noteCount: 1 });
    await asAssigned(h, 'Kim', async () => {
      for (const d of driversOf('Kim')) {
        const counted = countsOf(await list(d, { filter: inPipeline(p), columns: [...COUNTS] }))[deal.id];
        const timeline = ok<{ entries: { type: string }[] }>(await d.call('records.timeline.list', { recordId: deal.id, types: ['note', 'task'] }), 'her timeline');
        const seen = { taskCount: timeline.entries.filter((e) => e.type === 'task').length, noteCount: timeline.entries.filter((e) => e.type === 'note').length };
        expect({ counted, seen }, d.surface).toEqual({ counted: { taskCount: 1, noteCount: 1 }, seen: { taskCount: 1, noteCount: 1 } });
      }
    });
    const secretDeal = await opportunity(h, p);
    const secret = await project(h, { private: true, memberIds: [kimId] });
    await task(h, { recordIds: [secretDeal.id], projectId: secret.id });
    expect(countsOf(await list(sam(), { filter: inPipeline(p, { field: 'name', op: 'is', value: secretDeal.name }), columns: ['taskCount'] }))[secretDeal.id]?.taskCount).toBe(0);
    expect(countsOf(await list(kim(), { filter: inPipeline(p, { field: 'name', op: 'is', value: secretDeal.name }), columns: ['taskCount'] }))[secretDeal.id]?.taskCount).toBe(1);
  });

  it('appear only when asked as columns or chosen as card fields', async () => {
    const p = await pipeline(h);
    const deal = await opportunity(h, p);
    await task(h, { recordIds: [deal.id] });
    const absent = (l: ListOut) => l.opportunities.every((o) => !('taskCount' in o.fields) && !('noteCount' in o.fields));
    try {
      ok(await owner().call('opportunities.board.cards.set', { fields: [] }), 'no card fields');
      expect(absent(await list(owner(), { filter: inPipeline(p) })), 'a plain list').toBe(true);
      expect(absent(await list(owner(), { pipelineId: p.id })), 'a board with no card fields').toBe(true);
      const chosen = ok<{ fields: string[]; offered: string[] }>(await owner().call('opportunities.board.cards.set', { fields: ['value', ...COUNTS] }), 'choosing the counts as card fields');
      expect(COUNTS.filter((c) => !chosen.offered.includes(c))).toEqual([]);
      const board = await list(owner(), { pipelineId: p.id });
      expect(board.cardFields).toEqual(['value', ...COUNTS]);
      expect(countsOf(board)[deal.id]).toEqual({ taskCount: 1, noteCount: 0 });
      expect(absent(await list(owner(), { filter: inPipeline(p) })), 'a list with counts as card fields').toBe(true);
    } finally {
      await owner().call('opportunities.board.cards.set', { fields: [] });
    }
  });

  it('a board page of 50 cards counts every card right, at one read per count for the page', async () => {
    const p = await pipeline(h);
    const deals: string[] = [];
    for (let i = 0; i < 50; i++) deals.push((await opportunity(h, p)).id);
    for (const id of deals) await task(h, { recordIds: [id] });
    await task(h, { recordIds: deals });
    await task(h, { recordIds: deals });
    const done = await task(h, { recordIds: deals });
    ok(await owner().call('tasks.complete', { id: done.id }), 'completing the shared one');
    ok(await owner().call('records.notes.create', { recordIds: deals, body: 'Sent the brochure to all of them.' }), 'one note on every card');
    try {
      ok(await owner().call('opportunities.board.cards.set', { fields: [] }), 'no card fields');
      const plain = await timed(() => owner().call('opportunities.list', { pipelineId: p.id, stageId: p.stages[0]?.id, limit: 50 }));
      expect(ok<ListOut>(plain.outcome, 'the board page without counts').opportunities.every((o) => !('taskCount' in o.fields))).toBe(true);
      ok(await owner().call('opportunities.board.cards.set', { fields: [...COUNTS] }), 'choosing the counts');
      const counted = await timed(() => owner().call('opportunities.list', { pipelineId: p.id, stageId: p.stages[0]?.id, limit: 50 }));
      const board = ok<ListOut>(counted.outcome, 'the board page with counts');
      expect(board.opportunities.length).toBe(50);
      expect(new Set(board.opportunities.map((o) => JSON.stringify([o.fields['taskCount'], o.fields['noteCount']])))).toEqual(new Set([JSON.stringify([3, 1])]));
      expect(counted.to - counted.from, `with counts ${counted.to - counted.from} ms, without ${plain.to - plain.from} ms`).toBeLessThan(plain.to - plain.from + 3_000);
    } finally {
      await owner().call('opportunities.board.cards.set', { fields: [] });
    }
  });
});
