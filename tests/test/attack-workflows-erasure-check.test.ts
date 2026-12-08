// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { AsyncLocalStorage } from 'node:async_hooks';
import { appendAction } from '@mados/outbox';
import { newId } from '@mados/shared';
import { ToolError, type AnyTool, type ErrorCode } from '@mados/tools';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, defaultTools, type Driver, type Harness } from '../src/index.ts';
import { deadlocksAtStart, settledDeadlocks } from './attack-deadlocks.ts';
import { OWNER, code, ok, rest } from './attack-records.ts';
import { key, type Step } from './attack-workflows.ts';

const LONG = 6 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const ERASED = 'contacts.erased';
const READ = 'contacts.erasures.get';
const FOLLOW = 'workflows.enrollments.erase.follow';
const FIRE = 'workflows.triggers.fire';

const asking = new AsyncLocalStorage<string>();
const refusing = new Map<string, ErrorCode>();
const handled = new Map<string, string[]>();

function refusingRead(tool: AnyTool): AnyTool {
  return {
    ...tool,
    handler: async (input, context) => {
      const id = (input as { id?: string }).id ?? '';
      const refusal = asking.getStore() === undefined ? undefined : refusing.get(id);
      if (refusal !== undefined) {
        throw new ToolError({ code: refusal, message: `Contacts could not read this erasure just now (${refusal}).`, ...(refusal === 'operation_in_progress' ? { retryAfterSeconds: 1 } : {}) });
      }
      return tool.handler(input, context);
    },
  };
}

function watched(tool: AnyTool): AnyTool {
  return {
    ...tool,
    handler: (input, context) => {
      const event = input as { type?: string; recordId?: string | null };
      if (event.type !== ERASED || !event.recordId) return tool.handler(input, context);
      const at = `${tool.name} ${event.recordId}`;
      const note = (what: string) => handled.set(at, [...(handled.get(at) ?? []), what]);
      return asking.run(tool.name, async () => {
        try {
          const out = await tool.handler(input, context);
          note('answered');
          return out;
        } catch (error) {
          note(error instanceof ToolError ? `threw ${error.body.code}` : `threw ${String(error).slice(0, 200)}`);
          throw error;
        }
      });
    },
  };
}

let h: Harness;
beforeAll(async () => {
  h = await boot({
    template: await acceptanceTemplate(),
    engine: true,
    tools: (deps) => defaultTools(deps).map((tool) => (tool.name === READ ? refusingRead(tool) : tool.name === FOLLOW || tool.name === FIRE ? watched(tool) : tool)),
  });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const owner = (): Driver => rest(h, OWNER, 'Acme');
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function settles(): Promise<string> {
  try {
    await h.engine?.settle();
    return 'settled';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return /the batch is delivered again/.test(message) ? 'a job failed: delivered again' : message.slice(0, 300);
  }
}

async function settledAfter(): Promise<string> {
  let last = '';
  for (let i = 0; i < 120; i++) {
    last = await settles();
    const waiting = (await h.pools.admin.query<{ n: number }>('SELECT count(*)::int AS n FROM engine.event_retry')).rows[0]?.n ?? 0;
    if (last === 'settled' && waiting === 0) return last;
    if (last === 'settled') last = `settled, ${waiting} events still waiting`;
    await pause(500);
  }
  return last;
}

const handling = (tool: string, who: string): string[] => [...(handled.get(`${tool} ${who}`) ?? [])];

const PATIENTS: readonly [string, string][] = [
  ['Rosa', 'Delgado'],
  ['Marcus', 'Bell'],
  ['Elena', 'Sokolova'],
  ['Priya', 'Natarajan'],
  ['Tom', 'Fischer'],
];
let met = 0;

async function person(): Promise<string> {
  const n = met++;
  const [firstName, lastName] = PATIENTS[n % PATIENTS.length] ?? ['Rosa', 'Delgado'];
  const email = `${firstName}.${lastName}.${TAG}${n}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

let flows = 0;
async function flow(): Promise<string> {
  const n = ++flows;
  const all: Step[] = [
    { id: key('soon'), kind: 'wait', for: { amount: 5, unit: 'minutes' } },
    { id: key('tag'), kind: 'tags', action: 'add', tags: [`recall-${TAG}-${n}`] },
    { id: key('rest'), kind: 'wait', for: { amount: 30, unit: 'days' } },
    { id: key('note'), kind: 'note', body: 'Recall visit due' },
  ];
  const steps = all.map((s, i) => ({ ...s, next: all[i + 1]?.id ?? null }));
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Recall ${TAG}-${n}`, type: 'marketing', from: { format: 1, triggers: [], steps, settings: {} } }), 'making a workflow');
  ok(await owner().call('workflows.publish', { id: made.id }), 'publishing it');
  return made.id;
}

interface Run {
  id: string;
  status: string;
  endReason: string | null;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; reason: string | null }[];
}

const read = async (id: string): Promise<Run> => ok<Run>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');

async function enrolled(workflowId: string, recordId: string): Promise<string> {
  const id = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling').enrollments[0]?.id ?? '';
  for (let i = 0; i < 40 && (await read(id)).waitingOn === null; i++) {
    await h.engine?.settle();
    await pause(100);
  }
  return id;
}

async function engineStatus(id: string): Promise<string> {
  return (await h.pools.admin.query<{ status: string }>('SELECT status FROM engine.enrollments WHERE id = $1', [id])).rows[0]?.status ?? 'none';
}

const lines = (e: Run) => e.log.map((l) => `${l.stepId ?? 'trigger'} ${l.outcome}: ${l.reason ?? ''}`);
const asItStands = async (e: Run) => ({ status: e.status, endReason: e.endReason, engine: await engineStatus(e.id), log: lines(e) });
const asEnded = async (e: Run) => ({
  ended: `${e.status}/${e.endReason ?? ''} ended-entries:${e.log.filter((l) => l.outcome === 'ended').length} engine:${await engineStatus(e.id)}`,
  unscrubbed: e.log.filter((l) => l.outcome !== 'ended' && l.reason !== null).map((l) => `${l.stepId ?? 'trigger'}: ${l.reason ?? ''}`),
});
const ENDED = { ended: 'ended/Contact erased ended-entries:1 engine:ended', unscrubbed: [] };

async function patientWithRuns(): Promise<{ who: string; ids: string[]; was: Awaited<ReturnType<typeof asItStands>>[]; before: Run[] }> {
  const live = await flow();
  const unheard = await flow();
  const who = await person();
  const ids = [await enrolled(live, who), await enrolled(unheard, who)];
  ok(await owner().call('workflows.unpublish', { id: unheard }), 'unpublishing one of them');
  const before = await Promise.all(ids.map(read));
  return { who, ids, before, was: await Promise.all(before.map(asItStands)) };
}

function jobSaid(tool: string, who: string, during: number) {
  const all = handling(tool, who);
  const refused = all.slice(0, during);
  return {
    threw: [...new Set(refused.filter((x) => x !== 'answered').map((x) => x.replace(/^threw /, '')))],
    answeredWhileRefused: refused.includes('answered'),
    handedAgain: refused.length >= 2,
    thenAnswered: all.slice(during).filter((x) => x === 'answered').length,
  };
}

describe("a real erasure whose check Contacts' read refuses", () => {
  const loggedSince = (mark: number): string[] => {
    const lines = h.unexpectedErrors.slice(mark).flatMap(({ error }) => {
      const entry = error as { ev?: unknown; tool?: unknown; type?: unknown; error?: { code?: unknown } } | null;
      return entry !== null && typeof entry === 'object' && entry.ev === 'trigger_error' && entry.type === ERASED ? [`${String(entry.tool)}: ${String(entry.error?.code)}`] : [];
    });
    return [...new Set(lines)].sort();
  };

  async function erasedWhileRefused(refusal: ErrorCode, asAfter: (e: Run) => Promise<unknown>) {
    const { who, ids, before, was } = await patientWithRuns();
    const mark = h.unexpectedErrors.length;
    const deadlocks = await deadlocksAtStart(h);
    refusing.set(who, refusal);
    const refused: { erased?: string; first?: string; again?: string; during?: unknown[] } = {};
    const handledWhileRefused: Record<string, number> = {};
    try {
      ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
      refused.erased = code(await owner().call('contacts.get', { id: who }));
      refused.first = await settles();
      await pause(1_500);
      refused.again = await settles();
      refused.during = await Promise.all((await Promise.all(ids.map(read))).map(asItStands));
      for (const tool of [FOLLOW, FIRE]) handledWhileRefused[tool] = handling(tool, who).length;
    } finally {
      refusing.delete(who);
    }
    const settled = await settledAfter();
    const after = await Promise.all((await Promise.all(ids.map(read))).map(asAfter));
    const jobs = Object.fromEntries([FOLLOW, FIRE].map((tool) => [tool, jobSaid(tool, who, handledWhileRefused[tool] ?? 0)]));
    expect(before.map((e) => `${e.waitingOn?.kind ?? 'nothing'} ${e.log.some((l) => l.reason !== null)}`), 'guard: each run rested at its wait with a reason in its log to scrub').toEqual(['wait true', 'wait true']);
    return { seen: { ...refused, settled, after, jobs, deadlocks: (await settledDeadlocks(h)) - deadlocks }, logged: loggedSince(mark), was };
  }

  for (const refusal of ['internal', 'operation_in_progress'] as const) {
    it(`refused (${refusal}): her runs in a published and an unpublished workflow stay active, their logs unscrubbed with nothing added, and each job fails (${refusal}) and is handed the event again; once the read answers, both runs end "Contact erased", scrubbed, each job answering once, and no deadlock is broken`, async () => {
      const { seen, was } = await erasedWhileRefused(refusal, asEnded);
      expect(seen).toEqual({
        erased: 'not_found',
        first: 'settled',
        again: 'settled',
        during: was,
        settled: 'settled',
        after: [ENDED, ENDED],
        jobs: Object.fromEntries([FOLLOW, FIRE].map((tool) => [tool, { threw: [refusal], answeredWhileRefused: false, handedAgain: true, thenAnswered: 1 }])),
        deadlocks: 0,
      });
    }, LONG);
  }

  for (const refusal of ['forbidden', 'invalid_input'] as const) {
    it(`refused for good (${refusal}): each job fails once with it, logged as the engine's error, and is never handed the event again; her runs in a published and an unpublished workflow stay active with their logs as they were, even once the read answers again`, async () => {
      const { seen, logged, was } = await erasedWhileRefused(refusal, asItStands);
      expect({ ...seen, logged }).toEqual({
        erased: 'not_found',
        first: 'settled',
        again: 'settled',
        during: was,
        settled: 'settled',
        after: was,
        jobs: Object.fromEntries([FOLLOW, FIRE].map((tool) => [tool, { threw: [refusal], answeredWhileRefused: false, handedAgain: false, thenAnswered: 0 }])),
        deadlocks: 0,
        logged: [`${FOLLOW}: ${refusal}`, `${FIRE}: ${refusal}`].sort(),
      });
    }, LONG);
  }
});

describe('an erasure Contacts holds no record of', () => {
  async function raiseErased(contactId: string): Promise<void> {
    const tenant = await h.tenant(OWNER, 'Acme');
    await h.db.withTenantClient(tenant, (c) =>
      appendAction(
        c,
        tenant,
        { action: 'attack.raise', actionClass: 'irreversible', lines: [], events: [{ type: ERASED, schemaVersion: 1, recordKind: 'contact', recordId: contactId, data: { contactId, erasedAt: new Date(h.clock.now()).toISOString() } }] },
        { tenantEntered: true },
      ),
    );
  }

  it("the Owner's raw contacts.erased for a live Contact (not_found): each job asks once, takes her as not erased and is never handed it again; her runs stay active, their logs as they were with nothing added; a real erasure then ends both, \"Contact erased\", scrubbed", async () => {
    const { who, ids, was } = await patientWithRuns();
    await raiseErased(who);
    const first = await settles();
    await pause(1_500);
    const again = await settles();
    const after = await Promise.all((await Promise.all(ids.map(read))).map(asItStands));
    const jobs = Object.fromEntries([FOLLOW, FIRE].map((tool) => [tool, handling(tool, who)]));
    const alive = code(await owner().call('contacts.get', { id: who }));
    ok(await owner().call('contacts.erase', { id: who }), 'erasing her');
    const settled = await settledAfter();
    const erased = await Promise.all((await Promise.all(ids.map(read))).map(asEnded));
    expect({ first, again, after, jobs, alive, settled, erased }).toEqual({
      first: 'settled',
      again: 'settled',
      after: was,
      jobs: { [FOLLOW]: ['answered'], [FIRE]: ['answered'] },
      alive: 'ok',
      settled: 'settled',
      erased: [ENDED, ENDED],
    });
  }, LONG);
});
