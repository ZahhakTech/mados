// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import type { Outcome } from '../src/drivers.ts';
import { boot, type Harness } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key, live, manual, must } from './attack-workflows.ts';
import { SLOW, fileTag, outcomeOf, overlapped, pause } from './attack-workflows-started.ts';

const TAG = fileTag();
const ENROLLED = 'affiliates.affiliate.enrolled';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-affiliate-enrolled.${++tests}`;
});

const owner = () => rest(h, OWNER);
const names = new Map<string, string>();
const named = (id: unknown): string => (typeof id === 'string' ? (names.get(id) ?? `?${id.slice(0, 8)}`) : `?${JSON.stringify(id)}`);

let people = 0;
async function person(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}.${TAG}.${++people}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

let programs = 0;
async function program(alias: string, d = owner()): Promise<string> {
  const id = ok<{ id: string }>(
    await d.call('affiliate-programs.create', { name: `Bayside Dental ${alias} ${TAG}-${++programs}`, commission: { type: 'percent', percent: 10, per: 'sale' }, waitingDays: 0, referralWindowDays: 90 }),
    `the program ${alias}`,
  ).id;
  names.set(id, alias);
  return id;
}

const join = (programId: string, contactId: string): Promise<Outcome> => owner().call('affiliates.create', { programId, contactId });

async function joined(programId: string, contactId: string, label: string): Promise<string> {
  const id = ok<{ id: string }>(await join(programId, contactId), `adding ${label}`).id;
  names.set(id, label);
  return id;
}

async function calm(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await h.engine?.settle();
    await pause(1_000);
  }
}

async function told(contactId: string): Promise<string[]> {
  const { rows } = await h.pools.admin.query<{ data: Record<string, unknown> }>("SELECT data FROM outbox_events WHERE kind = 'business' AND event_type = $1 AND data->>'contactId' = $2 ORDER BY seq", [ENROLLED, contactId]);
  return rows.map((r) => `${named(r.data['affiliateId'])} in ${named(r.data['programId'])}${r.data['first'] === true ? ' (first)' : ''}`);
}

async function listening(kind: string, options: Record<string, unknown> = {}): Promise<string> {
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`partner ${TAG}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind, options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `${kind} ${TAG}-${key('w')}`, type: 'marketing', from }), `making a workflow on ${kind}`);
  ok(await owner().call('workflows.publish', { id: made.id }), `publishing a workflow on ${kind}`);
  return made.id;
}

async function handed(workflowId: string, contactId: string, n = 0): Promise<string[]> {
  const read = async () => {
    const list = ok<{ enrollments: { id: string; test: boolean }[] }>(await owner().call('workflows.enrollments.list', { workflowId, recordId: contactId, limit: 200 }), 'listing the runs');
    const out: string[] = [];
    for (const e of list.enrollments.filter((x) => !x.test).reverse()) {
      const run = ok<{ log: { stepId: string | null; outcome: string; input: unknown }[] }>(await owner().call('workflows.enrollments.get', { id: e.id }), 'reading a run');
      const input = (run.log.find((l) => l.stepId === null && l.outcome === 'started')?.input ?? {}) as Record<string, unknown>;
      out.push(`${named(input['affiliateId'])} in ${named(input['programId'])}`);
    }
    return out;
  };
  const until = Date.now() + 30_000;
  while ((await read()).length < n && Date.now() < until) {
    await h.engine?.settle();
    await pause(250);
  }
  await calm();
  return read();
}

describe('affiliate.enrolled and affiliate.created', () => {
  it("each affiliate added enrols once, handed the affiliate and the program, its program option taking only that program; the Contact's first affiliate Record ever creates once; a second program, and the same program again after a removal, enrol again and never create", async () => {
    const studio = await program('studio');
    const clinic = await program('clinic');
    const enrolled = await listening('affiliate.enrolled');
    const enrolledInStudio = await listening('affiliate.enrolled', { programId: studio });
    const created = await listening('affiliate.created');
    const grace = await person('Grace', 'Bennett');
    const omar = await person('Omar', 'Haddad');
    const first = await joined(studio, grace, 'studio#1');
    await joined(clinic, grace, 'clinic#1');
    ok(await owner().call('affiliates.remove', { id: first }), 'removing Grace from the studio program');
    await joined(studio, grace, 'studio#2');
    await joined(clinic, omar, 'clinic#2');
    await calm();
    expect({
      grace: await told(grace),
      omar: await told(omar),
      runs: {
        enrolled: await handed(enrolled, grace, 3),
        enrolledInStudio: await handed(enrolledInStudio, grace, 2),
        created: await handed(created, grace, 1),
        omarEnrolled: await handed(enrolled, omar, 1),
        omarCreated: await handed(created, omar, 1),
      },
    }).toEqual({
      grace: ['studio#1 in studio (first)', 'clinic#1 in clinic', 'studio#2 in studio'],
      omar: ['clinic#2 in clinic (first)'],
      runs: {
        enrolled: ['studio#1 in studio', 'clinic#1 in clinic', 'studio#2 in studio'],
        enrolledInStudio: ['studio#1 in studio', 'studio#2 in studio'],
        created: ['studio#1 in studio'],
        omarEnrolled: ['clinic#2 in clinic'],
        omarCreated: ['clinic#2 in clinic'],
      },
    });
  }, SLOW);

  it('an undo of the affiliate added raises nothing and starts nothing; adding them again after it enrols again', async () => {
    const studio = await program('studio');
    const created = await listening('affiliate.created');
    const enrolled = await listening('affiliate.enrolled');
    const hannah = await person('Hannah', 'Fischer');
    const added = await join(studio, hannah);
    const id = ok<{ id: string }>(added, 'adding Hannah').id;
    names.set(id, 'studio#3');
    await calm();
    const entryId = (added.ok ? (added.operation as { entryId?: string } | null)?.entryId : undefined) ?? '';
    must(entryId !== '', 'the add names no Activity log entry');
    const undone = await owner().call('activity-log.undo', { entryId });
    await calm();
    const afterUndo = { told: await told(hannah), enrolled: await handed(enrolled, hannah), created: await handed(created, hannah) };
    await joined(studio, hannah, 'studio#4');
    await calm();
    const now = (await told(hannah)).map((t) => t.replace(/ \(first\)$/, ''));
    expect({ undo: outcomeOf(undone), afterUndo, told: now, enrolled: await handed(enrolled, hannah, 2) }).toEqual({
      undo: 'ok',
      afterUndo: { told: ['studio#3 in studio (first)'], enrolled: ['studio#3 in studio'], created: ['studio#3 in studio'] },
      told: ['studio#3 in studio', 'studio#4 in studio'],
      enrolled: ['studio#3 in studio', 'studio#4 in studio'],
    });
  }, SLOW);

  it("a programId option that is no program here (Birch's, or one never made) stops the publish, naming the trigger; Acme's own publishes", async () => {
    const studio = await program('studio');
    const birch = await program('birch', rest(h, 'Birch Admin', 'Birch'));
    const publish = async (options: Record<string, unknown>): Promise<string> => {
      const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`partner ${TAG}`], next: null };
      const trigger = { id: key('t'), kind: 'affiliate.enrolled', options, filter: null, start: step.id };
      const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Program check ${key('w')}`, type: 'marketing', from: { format: 1, triggers: [trigger], steps: [step], settings: {} } }), 'drafting');
      const out = await owner().call('workflows.publish', { id: made.id });
      return out.ok ? 'ok' : `${out.error.code}${JSON.stringify(out.error).includes(trigger.id) ? ' naming the trigger' : ''}`;
    };
    expect({ own: await publish({ programId: studio }), birch: await publish({ programId: birch }), never: await publish({ programId: '01a20000-0000-7000-8000-000000000000' }) }).toEqual({
      own: 'ok',
      birch: 'invalid_input naming the trigger',
      never: 'invalid_input naming the trigger',
    });
  }, SLOW);
});

describe('two programs added at once for one Contact', () => {
  it("regression: each is added and enrols once, and affiliate.created is told and started exactly once, in each of three rounds, with no deadlock", async () => {
    const created = await listening('affiliate.created');
    const before = await deadlocksAtStart(h);
    const rounds: Record<string, unknown>[] = [];
    for (let i = 1; i <= 3; i++) {
      const a = await program(`north${i}`);
      const b = await program(`south${i}`);
      const sofia = await person(['Sofia', 'Lena', 'Nora'][i - 1] ?? 'Sofia', 'Moretti');
      const out = await overlapped(h, sofia, [() => join(a, sofia), () => join(b, sofia)], 'FOR NO KEY UPDATE');
      for (const [j, o] of out.outcomes.entries()) if (o.ok) names.set((o.data as { id: string }).id, `${j === 0 ? 'north' : 'south'}${i}#1`);
      await calm();
      const said = await told(sofia);
      rounds.push({ outcomes: out.outcomes.map(outcomeOf), told: said.length, first: said.filter((s) => s.endsWith('(first)')).length, created: (await handed(created, sofia, 1)).length });
    }
    const after = await settledDeadlocks(h);
    expect({ rounds, deadlocks: after - before }).toEqual({
      rounds: [1, 2, 3].map(() => ({ outcomes: ['ok', 'ok'], told: 2, first: 1, created: 1 })),
      deadlocks: 0,
    });
  }, SLOW);
});


it('regression: a direct affiliate add and a workflow add keep one partner without a deadlock', async () => {
  const campaign = await program('partners');
  const contact = await person('June', 'Bennett');
  const step = { id: key('aff'), kind: 'affiliate', action: 'add', campaignId: campaign };
  const workflow = await live(h, manual([step]));
  const before = await deadlocksAtStart(h);
  const holder = await h.pools.admin.connect();
  let direct: Promise<Outcome>;
  let enroll: Promise<Outcome>;
  try {
    await holder.query('BEGIN');
    const locked = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid FROM affiliate_programs WHERE id = $1 FOR UPDATE', [campaign]);
    const pid = locked.rows[0]?.pid;
    must(pid !== undefined, 'the synthetic affiliate program must exist');
    const waitForAdds = async (count: number) => {
      await expect.poll(async () => {
        const { rows } = await h.pools.admin.query<{ n: number }>(
          `WITH RECURSIVE waiting(pid) AS (
             SELECT a.pid FROM pg_stat_activity a WHERE a.datname = current_database() AND $1::int = ANY(pg_blocking_pids(a.pid))
             UNION
             SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid)) WHERE a.datname = current_database()
           ) SELECT count(*)::int AS n FROM waiting w JOIN pg_stat_activity a USING (pid) WHERE a.query ILIKE '%affiliate_programs%'`,
          [pid],
        );
        return rows[0]?.n;
      }, { timeout: 30_000, interval: 50 }).toBe(count);
    };
    direct = join(campaign, contact);
    await waitForAdds(1);
    enroll = owner().call('workflows.enrol', { workflowId: workflow.id, recordIds: [contact] });
    await waitForAdds(2);
  } finally {
    await holder.query('ROLLBACK');
    holder.release();
  }
  const [directOut, enrolled] = await Promise.all([direct, enroll]);
  const run = ok<{ enrollments: { id: string }[] }>(enrolled, 'enrolling the workflow').enrollments[0]?.id;
  await calm();
  const result = ok<{ status: string; log: { stepId: string | null; outcome: string; output: { id?: string } | null }[] }>(
    await owner().call('workflows.enrollments.get', { id: run }), 'reading the affiliate step',
  );
  const affiliates = ok<{ affiliates: { id: string }[] }>(await owner().call('affiliates.list', { programId: campaign, contactId: contact }), 'listing the partner');
  const deadlocks = (await settledDeadlocks(h)) - before;
  expect(deadlocks, 'transactions must finish without a database deadlock, even if the engine retries').toBe(0);
  const affiliate = ok<{ id: string }>(directOut, 'adding the partner directly');
  names.set(affiliate.id, 'partner');
  expect(affiliates.affiliates.map((row) => row.id)).toEqual([affiliate.id]);
  expect(result.status).toBe('finished');
  expect(result.log.filter((entry) => entry.stepId === step.id)).toMatchObject([{ outcome: 'done', output: { id: affiliate.id } }]);
  expect(await told(contact)).toEqual(['partner in partners (first)']);
}, SLOW);
