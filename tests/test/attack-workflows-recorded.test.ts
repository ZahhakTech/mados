// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Harness } from '../src/index.ts';
import { bootRecords } from './attack-records.ts';
import { OWNER, enrol, key, live, manual, note, ok, record, rest, tag, type Step } from './attack-workflows.ts';

let h: Harness;

beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 300_000);

afterAll(async () => {
  await h?.close();
});

interface Logged {
  status: string;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

async function stepEntries(recordId: string, since: Date): Promise<{ action: string; lines: number }[]> {
  const { rows } = await h.pools.admin.query<{ action: string; lines: number }>(
    `SELECT e.action, (SELECT count(*)::int FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id) AS lines
       FROM activity_log e
      WHERE e.principal_kind = 'workflow' AND e.at >= $2
        AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id
                     AND (l.record_id = $1 OR l.record_id IN (SELECT n.note_id FROM record_note_records n WHERE n.record_id = $1)))
      ORDER BY e.at`,
    [recordId, since],
  );
  return rows;
}

async function runThrough(workflowId: string, recordId: string): Promise<Logged> {
  const e = await enrol(h, workflowId, recordId);
  await h.engine?.settle();
  return ok<Logged>(await rest(h).call('workflows.enrollments.get', { id: e.id }), 'reading the Enrollment');
}

const internals = () => h.unexpectedErrors.filter((e) => e.tool === 'workflows.steps.run' || e.tool.startsWith('workflows.')).map((e) => `${e.tool}: ${String(e.error)}`);
const outcomeOf = (logged: Logged, step: Step) => logged.log.filter((x) => x.stepId === step.id).at(-1)?.outcome;

describe("workflows.steps.run's kept or changed", () => {
  it('a step whose tag the Contact lacks changes it: one entry by the workflow, with its line', async () => {
    const name = key('vip');
    const step = tag(name);
    const wf = await live(h, manual([step]));
    const contact = await record(h);
    const since = new Date();
    const logged = await runThrough(wf.id, contact);
    expect([logged.status, outcomeOf(logged, step)]).toEqual(['finished', 'done']);
    const left = await stepEntries(contact, since);
    expect(left.length, JSON.stringify(left)).toBe(1);
    expect(left[0]?.lines ?? 0).toBeGreaterThan(0);
    expect(internals()).toEqual([]);
  });

  it('a step whose ask already holds (the Contact has the tag) is kept: done in the log, no entry, no bug', async () => {
    const name = key('vip');
    const contact = await record(h);
    ok(await rest(h).call('records.tags.add', { recordId: contact, tags: [name] }), 'tagging the Contact first');
    const step = tag(name);
    const wf = await live(h, manual([step]));
    const since = new Date();
    const logged = await runThrough(wf.id, contact);
    expect([logged.status, outcomeOf(logged, step)]).toEqual(['finished', 'done']);
    expect(await stepEntries(contact, since), 'no entry for a step that changed nothing').toEqual([]);
    expect(internals()).toEqual([]);
  });

  it('a kept step then a changing one: the note leaves its one entry, the tag none', async () => {
    const name = key('vip');
    const contact = await record(h);
    ok(await rest(h).call('records.tags.add', { recordId: contact, tags: [name] }), 'tagging the Contact first');
    const first = tag(name);
    const second = note(`Recorded attack ${key('n')}`);
    const wf = await live(h, manual([first, second]));
    const since = new Date();
    const logged = await runThrough(wf.id, contact);
    expect([logged.status, outcomeOf(logged, first), outcomeOf(logged, second)]).toEqual(['finished', 'done', 'done']);
    const left = await stepEntries(contact, since);
    expect(left.length, JSON.stringify(left)).toBe(1);
    expect(internals()).toEqual([]);
  });

  it("a step refused for the Contact (a note on a Contact in the trash) is logged and leaves no entry and no bug", async () => {
    const contact = await record(h);
    const step = note(`On a trashed Contact ${key('n')}`);
    const wait = { id: key('wait'), kind: 'wait', seconds: 60 } as Step;
    const wf = await live(h, manual([wait, step]));
    const e = await enrol(h, wf.id, contact);
    await h.engine?.settle();
    ok(await rest(h, OWNER).call('contacts.delete', { id: contact }), 'putting the Contact in the trash');
    const since = new Date();
    await h.clock.advance(2 * 60_000);
    const { rows } = await h.pools.admin.query<{ status: string }>('SELECT status FROM workflow_enrollments WHERE id = $1', [e.id]);
    expect(rows[0]?.status, 'the Enrollment moved past the step').not.toBe('active');
    expect(await stepEntries(contact, since)).toEqual([]);
    expect(internals()).toEqual([]);
  });
});
