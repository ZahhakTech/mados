// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { OWNER, code, fresh, ok, opportunity, rest, said, undo, userId } from './attack-opportunities.ts';
import { STAFF_ACTIONS, asRole, bootRecords, type RoleSpec } from './attack-records.ts';
import { acct, copyIn, jobNow, pushNow, sub, type ItemOut, type JobOut, type PushOut } from './attack-shared.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ORDER = 'Cedar';

interface StageOut {
  id: string;
  name: string;
  color: string | null;
  probability: number | null;
  inReports: boolean;
  position: number;
}

interface PipelineOut {
  id: string;
  version: number;
  name: string;
  position: number;
  stages: StageOut[];
  visibleTo: string[] | null;
  deletedAt: string | null;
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

const owner = (subAccount = 'Acme'): Driver => rest(h, OWNER, subAccount);

function surfaces(subAccount = 'Acme'): [string, Driver][] {
  return [
    ['REST', rest(h, OWNER, subAccount)],
    ['CLI', h.as(OWNER, { subAccount }).driver('cli')],
    ['MCP', h.assistant(OWNER, { subAccount }).driver('mcp')],
  ];
}

type StageSpec = string | Record<string, unknown>;

async function make(d: Driver, stages: StageSpec[], name = fresh('Pipeline')): Promise<PipelineOut> {
  return ok<PipelineOut>(await d.call('pipelines.create', { name, stages: stages.map((s) => (typeof s === 'string' ? { name: s } : s)) }), `making ${name}`);
}

async function get(d: Driver, id: string): Promise<PipelineOut> {
  return ok<PipelineOut>(await d.call('pipelines.get', { id }), `reading the pipeline ${id}`);
}

async function listed(d: Driver, trash = false): Promise<PipelineOut[]> {
  return ok<{ pipelines: PipelineOut[] }>(await d.call('pipelines.list', trash ? { trash: true } : {}), 'listing pipelines').pipelines;
}

async function cleanSlate(): Promise<void> {
  for (const p of await listed(owner(ORDER))) ok(await owner(ORDER).call('pipelines.delete', { id: p.id }), `trashing ${p.name}`);
}

async function stored(ids: readonly string[]): Promise<Record<string, { position: number; version: number }>> {
  const { rows } = await h.pools.admin.query<{ id: string; position: number; version: string }>('SELECT id, position, version::text AS version FROM pipelines WHERE id = ANY ($1::uuid[])', [[...ids]]);
  return Object.fromEntries(rows.map((r) => [r.id, { position: r.position, version: Number(r.version) }]));
}

async function entriesIn(subAccount: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*) AS n FROM activity_log WHERE sub_account_id = $1', [h.world.subAccount(subAccount).id]);
  return Number(rows[0]?.n ?? 0);
}

interface Moved {
  outcome: Outcome;
  entries: string[];
  lines: { id: string; from: number | null; to: number | null }[];
}

async function movedBy(call: () => Promise<Outcome>): Promise<Moved> {
  const ids = async () => new Set((await h.pools.admin.query<{ id: string }>("SELECT id FROM activity_log WHERE action = 'pipelines.update'")).rows.map((r) => r.id));
  const seen = await ids();
  const outcome = await call();
  const entries = [...(await ids())].filter((id) => !seen.has(id));
  const { rows } = await h.pools.admin.query<{ id: string; from: number | null; to: number | null }>(
    `SELECT record_id AS id, (before->>'position')::int AS "from", (after->>'position')::int AS "to" FROM activity_log_lines
      WHERE entry_id = ANY ($1::uuid[]) AND record_kind = 'pipeline' ORDER BY line`,
    [entries],
  );
  return { outcome, entries, lines: rows };
}

const move = (d: Driver, id: string, position: number) => d.call('pipelines.update', { id, position });

async function four(d: Driver = owner(ORDER)): Promise<{ p: Record<'A' | 'B' | 'C' | 'D', PipelineOut>; order: (reader?: Driver) => Promise<[string, number][]> }> {
  await cleanSlate();
  const p = { A: await make(d, ['New'], fresh('A')), B: await make(d, ['New'], fresh('B')), C: await make(d, ['New'], fresh('C')), D: await make(d, ['New'], fresh('D')) };
  const letters = new Map(Object.entries(p).map(([letter, x]) => [x.id, letter]));
  const order = async (reader: Driver = d): Promise<[string, number][]> => (await listed(reader)).map((x) => [letters.get(x.id) ?? x.name, x.position]);
  return { p, order };
}

const lettersOf = (ps: Record<string, PipelineOut>) => new Map(Object.entries(ps).map(([letter, x]) => [x.id, letter]));

describe('order', () => {
  it('a new pipeline goes last, numbered after the live ones', async () => {
    const { order } = await four();
    expect(await order()).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
    ]);
  });

  for (const [surface] of [['REST'], ['CLI'], ['MCP']] as const) {
    it(`over ${surface}: the 3rd of four moved to 0, the 3rd then to 1, the 3rd then past the end; the list renumbered 0..3 each time`, async () => {
      const d = surfaces(ORDER).find(([s]) => s === surface)?.[1] ?? owner(ORDER);
      const { p, order } = await four();
      const first = ok<PipelineOut>(await move(d, p.C.id, 0), 'C to 0');
      expect(first.position).toBe(0);
      expect(await order(d)).toEqual([
        ['C', 0],
        ['A', 1],
        ['B', 2],
        ['D', 3],
      ]);
      expect(ok<PipelineOut>(await move(d, p.B.id, 1), 'B to 1').position).toBe(1);
      expect(await order(d)).toEqual([
        ['C', 0],
        ['B', 1],
        ['A', 2],
        ['D', 3],
      ]);
      expect(ok<PipelineOut>(await move(d, p.A.id, 99), 'A past the end').position).toBe(3);
      expect(await order(d)).toEqual([
        ['C', 0],
        ['B', 1],
        ['D', 2],
        ['A', 3],
      ]);
    });
  }

  it('one move is one Activity log entry, with a line for exactly the pipelines whose number changed; their versions alone go up', async () => {
    const { p } = await four();
    const before = await stored(Object.values(p).map((x) => x.id));
    const moved = await movedBy(() => move(owner(ORDER), p.C.id, 0));
    expect(code(moved.outcome), said(moved.outcome)).toBe('ok');
    expect(moved.entries).toHaveLength(1);
    const letters = lettersOf(p);
    expect(moved.lines.map((l) => [letters.get(l.id), l.from, l.to]).sort()).toEqual([
      ['A', 0, 1],
      ['B', 1, 2],
      ['C', 2, 0],
    ]);
    const after = await stored(Object.values(p).map((x) => x.id));
    expect(after[p.D.id], 'D did not move').toEqual(before[p.D.id]);
    for (const x of [p.A, p.B, p.C]) expect(after[x.id]?.version, letters.get(x.id)).toBe((before[x.id]?.version ?? 0) + 1);
  });

  it('a move to its own place writes nothing: no entry, no version, on every surface', async () => {
    const { p } = await four();
    const before = await stored(Object.values(p).map((x) => x.id));
    for (const [surface, d] of surfaces(ORDER)) {
      for (const [x, place] of [
        [p.B, 1],
        [p.D, 3],
        [p.D, 50],
      ] as const) {
        const moved = await movedBy(() => move(d, x.id, place));
        expect(code(moved.outcome), `${surface}: ${said(moved.outcome)}`).toBe('ok');
        expect(moved.entries, `${surface}: ${x.name} to ${place}`).toEqual([]);
      }
    }
    expect(await stored(Object.values(p).map((x) => x.id))).toEqual(before);
  });

  it('a list with a gap (a pipeline in the trash) is not renumbered by a move that changes no place', async () => {
    const { p, order } = await four();
    ok(await owner(ORDER).call('pipelines.delete', { id: p.B.id }), 'trashing B');
    const moved = await movedBy(() => move(owner(ORDER), p.A.id, 0));
    expect(code(moved.outcome), said(moved.outcome)).toBe('ok');
    expect(moved.entries).toEqual([]);
    expect(await order()).toEqual([
      ['A', 0],
      ['C', 2],
      ['D', 3],
    ]);
  });

  it('a negative or fractional place is refused as invalid_input naming position on every surface, and nothing is written', async () => {
    const { p } = await four();
    const before = await stored(Object.values(p).map((x) => x.id));
    const entries = await entriesIn(ORDER);
    for (const [surface, d] of surfaces(ORDER)) {
      for (const position of [-1, -100, 1.5]) {
        const answer = await move(d, p.C.id, position);
        expect(code(answer), `${surface} ${position}: ${said(answer)}`).toBe('invalid_input');
        expect(answer.ok ? [] : (answer.error.fields ?? []).map((f) => f.path), `${surface} ${position}`).toContain('position');
      }
    }
    expect(await stored(Object.values(p).map((x) => x.id))).toEqual(before);
    expect(await entriesIn(ORDER)).toBe(entries);
  });

  it('Undo puts the exact old order back, numbers included; the undo of the Undo moves it again', async () => {
    const { p, order } = await four();
    const moved = await movedBy(() => move(owner(ORDER), p.C.id, 0));
    const entryId = moved.entries[0] ?? '';
    const undone = ok<{ entryId: string; conflicts: unknown[] }>(await undo(owner(ORDER), entryId), 'undoing the move');
    expect(undone.conflicts).toEqual([]);
    expect(await order()).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 2],
      ['D', 3],
    ]);
    const redone = ok<{ conflicts: unknown[] }>(await undo(owner(ORDER), undone.entryId), 'undoing the undo');
    expect(redone.conflicts).toEqual([]);
    expect(await order()).toEqual([
      ['C', 0],
      ['A', 1],
      ['B', 2],
      ['D', 3],
    ]);
  });

  it('Undo puts back a list with a gap exactly as it was, gap included', async () => {
    const { p, order } = await four();
    ok(await owner(ORDER).call('pipelines.delete', { id: p.B.id }), 'trashing B');
    const moved = await movedBy(() => move(owner(ORDER), p.D.id, 0));
    expect(await order()).toEqual([
      ['D', 0],
      ['A', 1],
      ['C', 2],
    ]);
    ok(await undo(owner(ORDER), moved.entries[0] ?? ''), 'undoing the move');
    expect(await order()).toEqual([
      ['A', 0],
      ['C', 2],
      ['D', 3],
    ]);
  });

  it('regression: two moves at once both answer ok and both hold: the list ends as one order after the other would leave it', async () => {
    for (let round = 1; round <= 6; round++) {
      const { p, order } = await four();
      const [toFirst, toLast] = await Promise.all([move(owner(ORDER), p.D.id, 0), move(rest(h, OWNER, ORDER), p.A.id, 99)]);
      expect(code(toFirst), `round ${round}, D to 0: ${said(toFirst)}`).toBe('ok');
      expect(code(toLast), `round ${round}, A to last: ${said(toLast)}`).toBe('ok');
      expect(await order(), `round ${round}`).toEqual([
        ['D', 0],
        ['B', 1],
        ['C', 2],
        ['A', 3],
      ]);
    }
  });

  it('two moves at once end in a list numbered 0..n-1 with every pipeline once, and neither errs', async () => {
    for (let round = 1; round <= 4; round++) {
      const { p, order } = await four();
      const answers = await Promise.all([move(owner(ORDER), p.D.id, 0), move(rest(h, OWNER, ORDER), p.C.id, 0), move(rest(h, OWNER, ORDER), p.A.id, 2)]);
      for (const a of answers) expect(code(a), `round ${round}: ${said(a)}`).toBe('ok');
      const now = await order();
      expect(now.map(([, n]) => n), `round ${round}`).toEqual([0, 1, 2, 3]);
      expect(now.map(([l]) => l).sort(), `round ${round}`).toEqual(['A', 'B', 'C', 'D']);
    }
  });

  it('a pipeline in the trash is not counted and keeps its number; restored, it comes back without breaking the order', async () => {
    const { p, order } = await four();
    ok(await owner(ORDER).call('pipelines.delete', { id: p.B.id }), 'trashing B');
    const trashedBefore = (await stored([p.B.id]))[p.B.id];
    const moved = await movedBy(() => move(owner(ORDER), p.D.id, 0));
    expect(moved.lines.map((l) => l.id)).not.toContain(p.B.id);
    expect(await order()).toEqual([
      ['D', 0],
      ['A', 1],
      ['C', 2],
    ]);
    expect((await stored([p.B.id]))[p.B.id]).toEqual(trashedBefore);
    expect((await listed(owner(ORDER), true)).find((x) => x.id === p.B.id)?.position).toBe(1);
    ok(await owner(ORDER).call('pipelines.restore', { id: p.B.id }), 'restoring B');
    const restored = await order();
    expect(restored.map(([l]) => l).sort()).toEqual(['A', 'B', 'C', 'D']);
    const numbers = restored.map(([, n]) => n);
    expect(numbers, 'the list stays in order of its numbers').toEqual([...numbers].sort((a, b) => a - b));
    ok(await move(owner(ORDER), p.C.id, 0), 'C to 0 after the restore');
    const after = await order();
    expect(after.map(([, n]) => n)).toEqual([0, 1, 2, 3]);
    expect(after[0]?.[0]).toBe('C');
    expect(after.map(([l]) => l).sort()).toEqual(['A', 'B', 'C', 'D']);
  });

  it('ties (a trashed pipeline restored onto the number a newer one took) list by age; a move to its own place writes nothing; a move renumbers only those whose number changes, and Undo puts the tie back', async () => {
    await cleanSlate();
    const d = owner(ORDER);
    const a = await make(d, ['New'], fresh('A'));
    const b = await make(d, ['New'], fresh('B'));
    ok(await d.call('pipelines.delete', { id: b.id }), 'trashing B');
    const c = await make(d, ['New'], fresh('C'));
    expect(c.position, 'C takes the number after the live ones, which B in the trash still holds').toBe(1);
    ok(await d.call('pipelines.restore', { id: b.id }), 'restoring B');
    const letters = lettersOf({ A: a, B: b, C: c });
    const order = async () => (await listed(d)).map((x) => [letters.get(x.id), x.position]);
    expect(await order()).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 1],
    ]);
    const still = await movedBy(() => move(d, b.id, 1));
    expect(code(still.outcome), said(still.outcome)).toBe('ok');
    expect(still.entries, 'B is already second').toEqual([]);
    const before = await stored([a.id, b.id, c.id]);
    const moved = await movedBy(() => move(d, c.id, 1));
    expect(code(moved.outcome), said(moved.outcome)).toBe('ok');
    expect(moved.entries).toHaveLength(1);
    expect(moved.lines.map((l) => [letters.get(l.id), l.from, l.to])).toEqual([['B', 1, 2]]);
    expect(await order()).toEqual([
      ['A', 0],
      ['C', 1],
      ['B', 2],
    ]);
    const after = await stored([a.id, b.id, c.id]);
    expect(after[c.id], "C's own row holds its number and is not written").toEqual(before[c.id]);
    expect(after[a.id]).toEqual(before[a.id]);
    ok(await undo(d, moved.entries[0] ?? ''), 'undoing the move');
    expect(await order()).toEqual([
      ['A', 0],
      ['B', 1],
      ['C', 1],
    ]);
  });
});

const DEALS: RoleSpec = { rights: { opportunities: STAFF_ACTIONS, contacts: STAFF_ACTIONS } };

describe('rights', () => {
  it('a User without manage settings in Opportunities (the built-in User Role, a custom Role with every other right) is refused a move, a colour and inReports; nothing is written', async () => {
    const d = owner();
    const p = await make(d, [{ name: 'New', color: 'blue' }, 'Won']);
    const other = await make(d, ['New']);
    const [s0, s1] = p.stages;
    const asks: [string, Record<string, unknown>][] = [
      ['a move', { id: p.id, position: 0 }],
      ['a move of another', { id: other.id, position: 0 }],
      ['a colour', { id: p.id, stages: [{ id: s0?.id, name: s0?.name, color: 'green' }, { id: s1?.id, name: s1?.name }] }],
      ['a cleared colour', { id: p.id, stages: [{ id: s0?.id, name: s0?.name, color: null }, { id: s1?.id, name: s1?.name }] }],
      ['inReports', { id: p.id, stages: [{ id: s0?.id, name: s0?.name }, { id: s1?.id, name: s1?.name, inReports: false }] }],
    ];
    const before = await stored([p.id, other.id]);
    const entries = await entriesIn('Acme');
    for (const d2 of h.as('Sam', { subAccount: 'Acme' }).drivers) {
      for (const [what, input] of asks) expect(code(await d2.call('pipelines.update', input)), `Sam (${d2.surface}), ${what}`).toBe('forbidden');
    }
    await asRole(h, 'Kim', DEALS, async () => {
      for (const d2 of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        for (const [what, input] of asks) expect(code(await d2.call('pipelines.update', input)), `Kim (${d2.surface}), ${what}`).toBe('forbidden');
      }
    });
    expect(await stored([p.id, other.id])).toEqual(before);
    expect(await entriesIn('Acme')).toBe(entries);
    const now = await get(d, p.id);
    expect(now.stages.map((s) => [s.color, s.inReports])).toEqual([
      ['blue', true],
      [null, true],
    ]);
  });

  it("another Sub-account's pipeline answers not_found exactly as an id that names nothing, on every surface; nothing in either Sub-account is written", async () => {
    const birch = await make(owner('Birch'), [{ name: 'New', color: 'blue' }]);
    await make(owner('Birch'), ['New']);
    const birchIds = (await listed(owner('Birch'))).map((x) => x.id);
    const acmeIds = (await listed(owner())).map((x) => x.id);
    const before = { birch: await stored(birchIds), acme: await stored(acmeIds) };
    const entries = { acme: await entriesIn('Acme'), birch: await entriesIn('Birch') };
    const stageId = birch.stages[0]?.id;
    for (const [surface, d] of surfaces('Acme')) {
      const asks: [string, (id: string) => Record<string, unknown>][] = [
        ['a move to 0', (id) => ({ id, position: 0 })],
        ['a move past the end', (id) => ({ id, position: 99 })],
        ['a colour cleared', (id) => ({ id, stages: [{ id: stageId, name: 'New', color: null }] })],
        ['left out of reports', (id) => ({ id, stages: [{ id: stageId, name: 'New', inReports: false }] })],
      ];
      for (const [what, input] of asks) {
        const real = await d.call('pipelines.update', input(birch.id));
        const none = await d.call('pipelines.update', input(newId()));
        expect(code(real), `${surface}, ${what}: ${said(real)}`).toBe('not_found');
        expect(said(real), `${surface}, ${what}`).toBe(said(none));
      }
    }
    expect(await stored(birchIds)).toEqual(before.birch);
    expect(await stored(acmeIds)).toEqual(before.acme);
    expect(await entriesIn('Acme')).toBe(entries.acme);
    expect(await entriesIn('Birch')).toBe(entries.birch);
  });

  it('a move with a stale version is refused naming version, and no other pipeline is renumbered', async () => {
    const { p } = await four();
    ok(await owner(ORDER).call('pipelines.update', { id: p.C.id, name: fresh('C renamed') }), 'renaming C');
    const before = await stored(Object.values(p).map((x) => x.id));
    const answer = await owner(ORDER).call('pipelines.update', { id: p.C.id, version: p.C.version, position: 0 });
    expect(code(answer), said(answer)).toBe('invalid_input');
    expect(answer.ok ? [] : (answer.error.fields ?? []).map((f) => f.path)).toContain('version');
    expect(await stored(Object.values(p).map((x) => x.id))).toEqual(before);
  });

  it('a pipeline limited to other Users: a User outside it does not list or read it and is refused its move as for an id that names nothing; Kim, inside it, lists it; an Admin outside it moves it', async () => {
    const d = owner();
    const limited = await make(d, ['New']);
    ok(await d.call('pipelines.visibility.set', { id: limited.id, userIds: [userId(h, 'Kim')] }), 'limiting it to Kim');
    const sam = rest(h, 'Sam', 'Acme');
    expect((await listed(sam)).map((x) => x.id)).not.toContain(limited.id);
    expect((await listed(rest(h, 'Kim', 'Acme'))).map((x) => x.id)).toContain(limited.id);
    expect(code(await sam.call('pipelines.get', { id: limited.id }))).toBe('not_found');
    const hidden = await move(sam, limited.id, 0);
    const none = await move(sam, newId(), 0);
    expect(code(hidden)).not.toBe('ok');
    expect(said(hidden)).toBe(said(none));
    expect(code(await move(rest(h, 'Kim', 'Acme'), limited.id, 0)), 'Kim sees it but may not change settings').toBe('forbidden');
    const admin = rest(h, 'Acme Admin', 'Acme');
    expect((await listed(admin)).map((x) => x.id), 'an Admin sees every pipeline').toContain(limited.id);
    expect(ok<PipelineOut>(await move(admin, limited.id, 0), 'the Admin moving it first').position).toBe(0);
    expect((await listed(d))[0]?.id).toBe(limited.id);
    expect((await listed(rest(h, 'Kim', 'Acme')))[0]?.id).toBe(limited.id);
    expect((await listed(sam)).map((x) => x.id)).not.toContain(limited.id);
  });
});

describe("a stage's colour", () => {
  for (const [surface] of [['REST'], ['CLI'], ['MCP']] as const) {
    it(`over ${surface}: set, kept when left out, changed, cleared with null; Undo puts the previous colour back each time`, async () => {
      const d = surfaces('Acme').find(([s]) => s === surface)?.[1] ?? owner();
      const p = await make(d, [{ name: 'New', color: 'blue' }, 'Won']);
      const [n, w] = p.stages;
      const colours = async () => (await get(d, p.id)).stages.map((s) => s.color);
      expect(p.stages.map((s) => s.color)).toEqual(['blue', null]);
      ok(await d.call('pipelines.update', { id: p.id, stages: [{ id: n?.id, name: 'Fresh lead' }, { id: w?.id, name: 'Won' }] }), 'renaming New');
      expect(await colours()).toEqual(['blue', null]);
      const changed = await movedBy(() => d.call('pipelines.update', { id: p.id, stages: [{ id: n?.id, name: 'Fresh lead', color: 'green' }, { id: w?.id, name: 'Won', color: 'teal' }] }));
      expect(code(changed.outcome), said(changed.outcome)).toBe('ok');
      expect(await colours()).toEqual(['green', 'teal']);
      ok(await undo(d, changed.entries[0] ?? ''), 'undoing the colours');
      expect(await colours()).toEqual(['blue', null]);
      const cleared = await movedBy(() => d.call('pipelines.update', { id: p.id, stages: [{ id: n?.id, name: 'Fresh lead', color: null }, { id: w?.id, name: 'Won' }] }));
      expect(code(cleared.outcome), said(cleared.outcome)).toBe('ok');
      expect(await colours()).toEqual([null, null]);
      expect((await listed(d)).find((x) => x.id === p.id)?.stages.map((s) => s.color)).toEqual([null, null]);
      ok(await undo(d, cleared.entries[0] ?? ''), 'undoing the clear');
      expect(await colours()).toEqual(['blue', null]);
    });
  }

  it('a colour of spaces only is refused naming the stage, and the stage keeps its colour', async () => {
    const p = await make(owner(), [{ name: 'New', color: 'blue' }]);
    const answer = await owner().call('pipelines.update', { id: p.id, stages: [{ id: p.stages[0]?.id, name: 'New', color: '   ' }] });
    expect(code(answer), said(answer)).toBe('invalid_input');
    expect((await get(owner(), p.id)).stages[0]?.color).toBe('blue');
  });
});

async function report(d: Driver, pipelineId: string): Promise<ReportOut> {
  return ok<ReportOut>(await d.call('opportunities.report', { pipelineId }), 'the report');
}

describe('inReports', () => {
  for (const [surface] of [['REST'], ['CLI'], ['MCP']] as const) {
    it(`over ${surface}: true unless given, false kept when left out, a new stage counted, true counts it again, and Undo puts it back`, async () => {
      const d = surfaces('Acme').find(([s]) => s === surface)?.[1] ?? owner();
      const p = await make(d, ['A', { name: 'B', inReports: false }, 'C']);
      const counted = async () => (await get(d, p.id)).stages.map((s) => [s.name, s.inReports]);
      expect(p.stages.map((s) => s.inReports)).toEqual([true, false, true]);
      const [a, b, c] = p.stages;
      ok(await d.call('pipelines.update', { id: p.id, stages: [{ id: a?.id, name: 'A' }, { id: b?.id, name: 'Archive' }, { id: c?.id, name: 'C' }, { name: 'D' }] }), 'renaming B and adding D');
      expect(await counted()).toEqual([
        ['A', true],
        ['Archive', false],
        ['C', true],
        ['D', true],
      ]);
      const now = await get(d, p.id);
      const back = await movedBy(() => d.call('pipelines.update', { id: p.id, stages: now.stages.map((s) => ({ id: s.id, name: s.name, ...(s.name === 'Archive' ? { inReports: true } : {}) })) }));
      expect(code(back.outcome), said(back.outcome)).toBe('ok');
      expect((await counted()).map(([, r]) => r)).toEqual([true, true, true, true]);
      ok(await undo(d, back.entries[0] ?? ''), 'undoing it');
      expect((await counted()).map(([, r]) => r)).toEqual([true, false, true, true]);
    });
  }

  it("leaves a stage out of the report's stages; the stage before it takes movedOn from the next counted stage; totals, statuses, winRate, lost reasons and averages are the same either way", async () => {
    const d = owner();
    const p = await make(d, ['A', { name: 'B', inReports: false }, 'C']);
    const [a, b, c] = p.stages;
    await opportunity(h, p, { stageId: a?.id, value: { amountMicros: 1_000_000 } });
    const atB = await opportunity(h, p, { stageId: a?.id, value: { amountMicros: 2_000_000 } });
    ok(await d.call('opportunities.move', { id: atB.id, stageId: b?.id }), 'moving one to B');
    await opportunity(h, p, { stageId: c?.id, value: { amountMicros: 3_000_000 } });
    await opportunity(h, p, { stageId: a?.id, value: { amountMicros: 4_000_000 }, status: 'won' });
    const lost = await opportunity(h, p, { stageId: a?.id, value: { amountMicros: 5_000_000 } });
    ok(await d.call('opportunities.status.set', { id: lost.id, status: 'lost', lostReason: 'Price' }), 'losing one on price');
    const out = await report(d, p.id);
    expect(out.stages).toEqual([
      { stageId: a?.id, reached: 5, movedOn: 2 },
      { stageId: c?.id, reached: 2, movedOn: 1 },
    ]);
    ok(await d.call('pipelines.update', { id: p.id, stages: [{ id: a?.id, name: 'A' }, { id: b?.id, name: 'B', inReports: true }, { id: c?.id, name: 'C' }] }), 'counting B');
    const all = await report(d, p.id);
    expect(all.stages).toEqual([
      { stageId: a?.id, reached: 5, movedOn: 3 },
      { stageId: b?.id, reached: 3, movedOn: 2 },
      { stageId: c?.id, reached: 2, movedOn: 1 },
    ]);
    const withoutStages = (r: ReportOut) => ({ pipelineId: r.pipelineId, total: r.total, statuses: r.statuses, winRate: r.winRate, lostReasons: r.lostReasons, averageWon: r.averageWon, averageDaysToWin: r.averageDaysToWin });
    expect(withoutStages(out)).toEqual(withoutStages(all));
    expect({ total: all.total, winRate: all.winRate, lost: all.lostReasons }).toEqual({
      total: 5,
      winRate: 0.5,
      lost: [{ reason: 'Price', count: 1, value: { amountMicros: 5_000_000, currency: 'USD' } }],
    });
  });

  it('the last stage left out: the stage before it takes movedOn from won', async () => {
    const d = owner();
    const p = await make(d, ['A', 'B', { name: 'Archive', inReports: false }]);
    const [a, b] = p.stages;
    await opportunity(h, p, { stageId: a?.id });
    await opportunity(h, p, { stageId: b?.id });
    await opportunity(h, p, { stageId: a?.id, status: 'won' });
    expect((await report(d, p.id)).stages).toEqual([
      { stageId: a?.id, reached: 3, movedOn: 2 },
      { stageId: b?.id, reached: 2, movedOn: 1 },
    ]);
  });

  it('the first stage left out: the report starts at the first counted stage, which a deal only in the left-out one has not reached', async () => {
    const d = owner();
    const p = await make(d, [{ name: 'Inbox', inReports: false }, 'A', 'B']);
    const [inbox, a, b] = p.stages;
    await opportunity(h, p, { stageId: inbox?.id });
    await opportunity(h, p, { stageId: a?.id });
    await opportunity(h, p, { stageId: b?.id });
    const out = await report(d, p.id);
    expect(out.total).toBe(3);
    expect(out.stages).toEqual([
      { stageId: a?.id, reached: 2, movedOn: 1 },
      { stageId: b?.id, reached: 1, movedOn: 0 },
    ]);
  });

  it('regression: a deal parked in a left-out Archive stage counts as reaching no counted stage past the one it came from', async () => {
    const d = owner();
    const p = await make(d, ['New', 'Proposal', { name: 'Archive', inReports: false }]);
    const [n, proposal, archive] = p.stages;
    const parked = await opportunity(h, p, { stageId: n?.id });
    ok(await d.call('opportunities.move', { id: parked.id, stageId: archive?.id }), 'parking it in Archive');
    await opportunity(h, p, { stageId: n?.id });
    expect((await report(d, p.id)).stages).toEqual([
      { stageId: n?.id, reached: 2, movedOn: 0 },
      { stageId: proposal?.id, reached: 0, movedOn: 0 },
    ]);
  });

  it('a Role hiding the value is still refused the report of a pipeline with a stage left out, which the Owner reads', async () => {
    const d = owner();
    const p = await make(d, ['A', { name: 'B', inReports: false }, 'C']);
    await opportunity(h, p, { stageId: p.stages[1]?.id });
    expect(code(await d.call('opportunities.report', { pipelineId: p.id }))).toBe('ok');
    await asRole(h, 'Kim', { ...DEALS, hiddenFields: ['value'] }, async () => {
      for (const d2 of h.as('Kim', { subAccount: 'Acme' }).drivers) {
        const answer = await d2.call('opportunities.report', { pipelineId: p.id });
        expect(code(answer), `${d2.surface}: ${said(answer)}`).toBe('forbidden');
      }
    });
  });
});

describe('copying a left-out stage', () => {
  it('a Snapshot applied to another Sub-account keeps a left-out stage left out, the others counted, and the colours', async () => {
    const p = await make(owner(), [{ name: 'Lead', color: 'teal' }, { name: 'Archive', color: 'sand', inReports: false }, 'Won'], fresh('Snapshot pipeline'));
    const snap = ok<{ id: string }>(await acct(h).call('snapshots.create', { name: fresh('Snapshot'), fromSubAccountId: sub(h, 'Acme'), items: [{ kind: 'pipeline', id: p.id }] }), 'making the Snapshot');
    const job = await jobNow(h, ok<JobOut>(await acct(h).call('snapshots.apply', { id: snap.id, subAccountIds: [sub(h, 'Birch')] }), 'applying it to Birch').jobId);
    const copied = job.results.find((r) => r.subAccountId === sub(h, 'Birch'))?.copied.find((c) => c.kind === 'pipeline');
    expect(copied, JSON.stringify(job.results)).toBeDefined();
    const copy = await get(owner('Birch'), copied?.newId ?? '');
    expect(copy.stages.map((s) => [s.name, s.inReports, s.color])).toEqual([
      ['Lead', true, 'teal'],
      ['Archive', false, 'sand'],
      ['Won', true, null],
    ]);
  });

  async function linked(definition: unknown): Promise<{ item: ItemOut; copyId: string }> {
    const made = ok<ItemOut>(await acct(h).call('shared-items.create', { kind: 'pipeline', name: fresh('Shared pipeline'), definition }), 'making the item');
    const item = ok<{ item: ItemOut }>(await acct(h).call('shared-items.link', { id: made.id, subAccountIds: [sub(h, 'Acme')] }), 'linking it to Acme').item;
    const copy = copyIn(h, item, 'Acme');
    if (!copy) throw new Error(`no copy in Acme: ${JSON.stringify(item.copies)}`);
    return { item, copyId: copy.objectId };
  }

  async function publish(item: ItemOut, definition: unknown): Promise<string | undefined> {
    const published = ok<{ push: PushOut | null }>(await acct(h).call('shared-items.publish', { id: item.id, definition }), 'publishing the next version');
    if (published.push === null) throw new Error('the publish started no push');
    return (await pushNow(h, published.push.id)).results.find((r) => r.subAccountId === sub(h, 'Acme'))?.status;
  }

  const V1 = { stages: [{ key: 'lead', name: 'Lead', color: 'pink' }, { key: 'archive', name: 'Archive', inReports: false }, { key: 'won', name: 'Won' }] };

  it("a Shared item's copy keeps a left-out stage left out and the others counted", async () => {
    const { copyId } = await linked(V1);
    expect((await get(owner(), copyId)).stages.map((s) => [s.name, s.inReports, s.color])).toEqual([
      ['Lead', true, 'pink'],
      ['Archive', false, null],
      ['Won', true, null],
    ]);
  });

  it("a Shared item's next version that leaves out another stage reaches the copy", async () => {
    const { item, copyId } = await linked(V1);
    const status = await publish(item, { stages: [{ key: 'lead', name: 'Lead', color: 'pink' }, { key: 'archive', name: 'Archive', inReports: false }, { key: 'won', name: 'Won', inReports: false }] });
    expect(status).toBe('updated');
    expect((await get(owner(), copyId)).stages.map((s) => s.inReports)).toEqual([true, false, false]);
  });

  it("regression: a Shared item's next version that counts a left-out stage again counts it on the copy", async () => {
    const { item, copyId } = await linked(V1);
    const status = await publish(item, { stages: [{ key: 'lead', name: 'Lead', color: 'pink', inReports: true }, { key: 'archive', name: 'Archive', color: null, inReports: true }, { key: 'won', name: 'Won', color: null, inReports: true }] });
    expect(status).toBe('updated');
    expect((await get(owner(), copyId)).stages.map((s) => [s.name, s.inReports])).toEqual([
      ['Lead', true],
      ['Archive', true],
      ['Won', true],
    ]);
  });

  it("regression: a Shared item's next version that drops a stage's colour (null) clears it on the copy", async () => {
    const { item, copyId } = await linked(V1);
    const status = await publish(item, { stages: [{ key: 'lead', name: 'Lead', color: null, inReports: true }, { key: 'archive', name: 'Archive', color: null, inReports: false }, { key: 'won', name: 'Won', color: null, inReports: true }] });
    expect(status).toBe('updated');
    expect((await get(owner(), copyId)).stages.map((s) => [s.color, s.inReports])).toEqual([
      [null, true],
      [null, false],
      [null, true],
    ]);
  });

  it("a Shared item's next version written without color or inReports (as definitions were before) keeps the copy's colour and left-out stage, as specified", async () => {
    const { item, copyId } = await linked(V1);
    const status = await publish(item, { stages: [{ key: 'lead', name: 'Lead' }, { key: 'archive', name: 'Archive' }, { key: 'won', name: 'Won' }, { key: 'lost', name: 'Lost' }] });
    expect(status).toBe('updated');
    expect((await get(owner(), copyId)).stages.map((s) => [s.name, s.color, s.inReports])).toEqual([
      ['Lead', 'pink', true],
      ['Archive', null, false],
      ['Won', null, true],
      ['Lost', null, true],
    ]);
  });
});

const STRIP = (column: string) => `(SELECT jsonb_agg(s - 'inReports' ORDER BY i) FROM jsonb_array_elements(${column}) WITH ORDINALITY AS t(s, i))`;

describe('stored before inReports', () => {
  it('a pipeline whose stages were stored without inReports reads every stage as counted, lists them so, reports them all, and keeps them counted through an edit', async () => {
    const d = owner();
    const p = await make(d, ['A', { name: 'B', inReports: false }, 'C']);
    await h.pools.admin.query(`UPDATE pipelines SET stages = ${STRIP('stages')} WHERE id = $1`, [p.id]);
    const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*) AS n FROM pipelines p, jsonb_array_elements(p.stages) s WHERE p.id = $1 AND s ? 'inReports'", [p.id]);
    expect(Number(rows[0]?.n), 'the stored stages hold no inReports').toBe(0);
    for (const [surface, d2] of surfaces('Acme')) {
      expect((await get(d2, p.id)).stages.map((s) => s.inReports), surface).toEqual([true, true, true]);
      expect((await listed(d2)).find((x) => x.id === p.id)?.stages.map((s) => s.inReports), surface).toEqual([true, true, true]);
    }
    await opportunity(h, p, { stageId: p.stages[1]?.id });
    expect((await report(d, p.id)).stages.map((s) => s.stageId)).toEqual(p.stages.map((s) => s.id));
    ok(await d.call('pipelines.update', { id: p.id, stages: p.stages.map((s) => ({ id: s.id, name: `${s.name} renamed` })) }), 'renaming every stage');
    expect((await get(d, p.id)).stages.map((s) => s.inReports)).toEqual([true, true, true]);
  });

  it('Undo of an entry whose lines were written before inReports puts the stages back counted', async () => {
    const d = owner();
    const p = await make(d, ['A', 'B']);
    const [a, b] = p.stages;
    const changed = await movedBy(() => d.call('pipelines.update', { id: p.id, stages: [{ id: a?.id, name: 'A' }, { id: b?.id, name: 'B', inReports: false }] }));
    const entryId = changed.entries[0] ?? '';
    expect((await get(d, p.id)).stages.map((s) => s.inReports)).toEqual([true, false]);
    await h.pools.admin.query(`UPDATE activity_log_lines SET before = jsonb_set(before, '{stages}', ${STRIP("before->'stages'")}) WHERE entry_id = $1 AND record_kind = 'pipeline'`, [entryId]);
    const undone = ok<{ conflicts: unknown[] }>(await undo(d, entryId), 'undoing it');
    expect(undone.conflicts).toEqual([]);
    expect((await get(d, p.id)).stages.map((s) => [s.name, s.inReports])).toEqual([
      ['A', true],
      ['B', true],
    ]);
  });
});
