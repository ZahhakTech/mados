// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, type TenantContext } from '@mados/shared';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Harness } from '../src/index.ts';
import { aiUsage, type UsageEvent } from './attack-ai.ts';
import { ADMIN, approvalOf, connect } from './attack-prompt-injection.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key, live, manual, note, type Step } from './attack-workflows.ts';

let h: Harness;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  await h.pools.admin.query("UPDATE accounts SET created_at = now() - interval '31 days' WHERE id = $1", [h.world.account('Harbor').id]);
  ok(await rest(h, OWNER, null).call('wallet.topups.create', { amount: { amountMicros: 500_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(() => {
  if (h) h.currentStep = `attack-workflows-outside-once.${++tests}`;
});

const SLOW = 300_000;
const CHARGED = ['settled', 'charged', 'charged_late', 'deferred'];
const owner = () => rest(h, OWNER);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function settle(rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await h.engine?.settle();
    await sleep(150);
  }
}
async function later(seconds: number): Promise<void> {
  for (let i = 0; i < seconds / 5; i++) {
    await h.clock.advance(5_000);
    await settle(1);
  }
}

interface Run {
  id: string;
  status: string;
  currentStepId: string | null;
  waitingOn: { kind: string; reason?: string | null; requestId?: string | null } | null;
  log: { stepId: string | null; outcome: string; branch?: string | null; reason: string | null; output?: unknown }[];
}
const read = async (id: string): Promise<Run> => ok<Run>(await owner().call('workflows.enrollments.get', { id }), 'reading the Enrollment');

async function person(firstName: string, lastName: string): Promise<string> {
  const email = `${firstName}.${lastName}.${key('p')}@baysidedental.example`.toLowerCase();
  return ok<{ id: string }>(await owner().call('contacts.create', { firstName, lastName, email }), `adding ${firstName} ${lastName}`).id;
}

function gateOf() {
  let arrived: () => void = () => undefined;
  const first = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  let release: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { first, arrived: () => arrived(), opened, release: () => release() };
}

function intake(name: string, holds: (body: string) => boolean = () => true, status = 200) {
  const host = `${name}.baysidedental.example`;
  const gate = gateOf();
  let received = 0;
  let held = false;
  const bodies: string[] = [];
  h.fakes.http.serve(host, async (request) => {
    const body = await request.text();
    received++;
    bodies.push(body);
    if (!held && holds(body)) {
      held = true;
      gate.arrived();
      await gate.opened;
    }
    return status < 300 ? { status, body: { accepted: true } } : { status, body: { error: 'The intake form is missing the date of birth.' } };
  });
  const ids = () => h.fakes.http.requests.filter((r) => new URL(r.url).hostname === host).map((r) => r.headers['webhook-id'] ?? '');
  return { host, url: `https://${host}/patients/intake`, first: gate.first, release: gate.release, received: () => received, bodies: () => [...bodies], ids };
}

async function stepOperations(): Promise<string> {
  const { rows } = await h.pools.admin.query<{ row: unknown }>(
    "SELECT json_build_object('state', state, 'created', created_at, 'expires', expires_at, 'never', never_again) AS row FROM tool_operations WHERE tool = 'workflows.steps.run' ORDER BY created_at DESC LIMIT 3",
  );
  return JSON.stringify(rows.map((r) => r.row));
}

async function heldWebhook(name: string, during: (s: { run: string; contact: string; wf: string }) => Promise<void>) {
  const host = intake(name);
  const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: host.url, body: { patient: '{{contact.id}}', reason: 'new patient intake' } };
  const s = await heldRun([hook, note('Intake form sent to the front desk')], host, during);
  return { ...s, hook, host };
}

async function heldRun(steps: Step[], gate: { first: Promise<void>; release: () => void }, during: (s: { run: string; contact: string; wf: string }) => Promise<void>, contact?: string) {
  const wf = (await live(h, manual(steps))).id;
  const enrolled = contact ?? (await person('Rosa', 'Delgado'));
  const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [enrolled] }), 'enrolling').enrollments[0]?.id ?? '';
  const going = settle(4);
  const arrived = await Promise.race([gate.first.then(() => true), sleep(60_000).then(() => false)]);
  try {
    if (arrived) await during({ run, contact: enrolled, wf });
  } finally {
    gate.release();
  }
  await going;
  return { run, contact: enrolled, wf, arrived };
}

async function pausedAndResumed(steps: Step[], gate: { first: Promise<void>; release: () => void }) {
  const seen = { wf: '', arrived: false, paused: '', resumed: '', status: '', log: [] as [string | null, string][], said: '' };
  const mark = h.unexpectedErrors.length;
  const s = await heldRun(steps, gate, async ({ wf }) => {
    const out = await owner().call('workflows.pause', { id: wf });
    seen.paused = out.ok ? 'ok' : out.error.code;
  });
  seen.wf = s.wf;
  seen.arrived = s.arrived;
  await later(20);
  const out = await owner().call('workflows.resume', { id: s.wf });
  seen.resumed = out.ok ? 'ok' : out.error.code;
  await later(60);
  const e = await read(s.run);
  seen.status = e.status;
  seen.log = e.log.map((l) => [l.stepId, `${l.outcome}${l.branch ? `:${l.branch}` : ''}`]);
  seen.said = `errors: ${h.unexpectedErrors.slice(mark).map((x) => `${x.tool}: ${String(x.error).slice(0, 300)}`).join(' || ')} ## ${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 1200)}`;
  return seen;
}

const hookEntries = (e: Run, hookId: string) => e.log.filter((l) => l.stepId === hookId).map((l) => l.outcome);

describe("Harbor's Activity log refusing every entry while the request is out", () => {
  const seen = { arrived: false, received: 0, hook: [] as string[], status: '', said: '' };
  beforeAll(async () => {
    const s = await heldWebhook('intake-a', async () => {
      await h.failActivityLog(h.world.account('Harbor').id);
    });
    seen.arrived = s.arrived;
    const after = await stepOperations();
    await h.clearFaults();
    for (let i = 0; i < 20; i++) {
      await h.clock.advance(60_000);
      await settle(1);
    }
    seen.received = s.host.received();
    const e = await read(s.run);
    seen.hook = hookEntries(e, s.hook.id);
    seen.status = e.status;
    seen.said = `operations after the hold: ${after} ## ${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 800)}`;
  }, SLOW);

  it('the request reached the host once in 20 minutes, and the run finished with its webhook step done once', () => {
    expect({ arrived: seen.arrived, received: seen.received, status: seen.status, hook: seen.hook }, seen.said).toEqual({ arrived: true, received: 1, status: 'finished', hook: ['done'] });
  });
});

describe("the enrolled Contact merged into another while the request is out", () => {
  const seen = { arrived: false, merged: '', received: 0, ids: [] as string[], status: '', hook: [] as string[], said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    let kept = '';
    const s = await heldWebhook('intake-d', async ({ contact }) => {
      kept = await person('Rosa', 'Delgado-Vance');
      const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: kept, mergeId: contact }), 'previewing the merge');
      const out = await owner().call('contacts.merge.apply', { previewId: preview.id });
      seen.merged = out.ok ? 'ok' : out.error.code;
    });
    seen.arrived = s.arrived;
    const after = await stepOperations();
    await later(60);
    seen.received = s.host.received();
    seen.ids = s.host.ids();
    const e = await read(s.run);
    seen.status = e.status;
    seen.hook = hookEntries(e, s.hook.id);
    seen.said = `errors: ${h.unexpectedErrors.slice(mark).map((x) => `${x.tool}: ${String(x.error).slice(0, 300)}`).join(' || ')} ## operations after the hold: ${after} ## now: ${await stepOperations()} ## ids ${JSON.stringify(seen.ids)} ## ${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 800)}`;
  }, SLOW);

  it("the request reached the host once, and the run, moved to the kept Contact, is not run twice", () => {
    expect({ arrived: seen.arrived, merged: seen.merged, received: seen.received, hookDoneTwice: seen.hook.filter((o) => o === 'done').length > 1 }, seen.said).toEqual({ arrived: true, merged: 'ok', received: 1, hookDoneTwice: false });
  });
});

describe('the enrolled Contact sent to the trash while the request is out', () => {
  const seen = { arrived: false, trashed: '', received: 0, hook: [] as string[], said: '' };
  beforeAll(async () => {
    const s = await heldWebhook('intake-b', async ({ contact }) => {
      const out = await owner().call('contacts.delete', { id: contact });
      seen.trashed = out.ok ? 'ok' : out.error.code;
    });
    seen.arrived = s.arrived;
    await later(60);
    seen.received = s.host.received();
    const e = await read(s.run);
    seen.hook = hookEntries(e, s.hook.id);
    seen.said = `${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 1200)}`;
  }, SLOW);

  it('the request reached the host once, and the step is not run twice', () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, received: seen.received, hookDoneTwice: seen.hook.filter((o) => o === 'done').length > 1 }, seen.said).toEqual({ arrived: true, trashed: 'ok', received: 1, hookDoneTwice: false });
  });
});

describe('the workflow paused while the request is out, then resumed', () => {
  const seen = { arrived: false, paused: '', resumed: '', receivedPaused: 0, received: 0, hook: [] as string[], status: '', said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const s = await heldWebhook('intake-c', async ({ wf }) => {
      const out = await owner().call('workflows.pause', { id: wf });
      seen.paused = out.ok ? 'ok' : out.error.code;
    });
    seen.arrived = s.arrived;
    await later(20);
    seen.receivedPaused = s.host.received();
    seen.said = `errors: ${h.unexpectedErrors.slice(mark).map((e) => `${e.tool}: ${String(e.error).slice(0, 300)}`).join(' || ')} ## operations while paused: ${await stepOperations()} ## `;
    const out = await owner().call('workflows.resume', { id: s.wf });
    seen.resumed = out.ok ? 'ok' : out.error.code;
    await later(60);
    seen.received = s.host.received();
    const e = await read(s.run);
    seen.hook = hookEntries(e, s.hook.id);
    seen.status = e.status;
    seen.said += `ids ${JSON.stringify(s.host.ids())} ## ${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 1200)}`;
  }, SLOW);

  it('the scene: the request reached the host, the workflow was paused and resumed, nothing more was sent while it was paused, and the run then finished with its webhook step logged done once', () => {
    expect({ arrived: seen.arrived, paused: seen.paused, receivedPaused: seen.receivedPaused, resumed: seen.resumed, status: seen.status, hook: seen.hook }, seen.said).toEqual({
      arrived: true,
      paused: 'ok',
      receivedPaused: 1,
      resumed: 'ok',
      status: 'finished',
      hook: ['done'],
    });
  });
  it('regression: a webhook not safe to repeat, whose request went out just before its workflow was paused, is not sent a second time when the workflow is resumed', () => {
    expect(seen.received, seen.said).toBe(1);
  });
});

describe("a code step's request to its host held while the workflow is paused, then resumed", () => {
  let host: ReturnType<typeof intake>;
  let seen: Awaited<ReturnType<typeof pausedAndResumed>>;
  let codeId = '';
  beforeAll(async () => {
    host = intake('intake-f');
    const step: Step = {
      id: key('code'),
      kind: 'code',
      language: 'javascript',
      source: `async function main(inputs) { const r = await fetch('${host.url}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patient: inputs.patient }) }); return { status: r.status }; }`,
      inputs: { patient: '{{contact.id}}' },
      allowHosts: [host.host],
      branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    };
    codeId = step.id;
    seen = await pausedAndResumed([step], host);
  }, SLOW);

  it('the scene: the request reached the host, the workflow was paused and resumed, and the run finished with its code step logged once (it took its success branch)', () => {
    expect({ arrived: seen.arrived, paused: seen.paused, resumed: seen.resumed, status: seen.status, code: seen.log.filter(([id]) => id === codeId).map(([, outcome]) => outcome) }, seen.said).toEqual({
      arrived: true,
      paused: 'ok',
      resumed: 'ok',
      status: 'finished',
      code: ['branched:success'],
    });
  });
  it("regression: a code step's request to its host, sent just before its workflow was paused, is not sent a second time when the workflow is resumed", () => {
    expect(host.received(), seen.said).toBe(1);
  });
});

describe("an AI step's model call held while the workflow is paused, then resumed", () => {
  let seen: Awaited<ReturnType<typeof pausedAndResumed>>;
  let asked = 0;
  let aiId = '';
  let charged: string[] = [];
  beforeAll(async () => {
    const before = (await aiUsage(h)).map((u) => u.opId);
    const gate = gateOf();
    const port = h.fakes.ai.provider;
    const original = port.generate.bind(port);
    port.generate = async (request) => {
      asked++;
      if (asked === 1) {
        gate.arrived();
        await gate.opened;
      }
      return original(request);
    };
    h.fakes.ai.script([{ text: 'Welcome to Bayside Dental, Rosa: your first cleaning is on us.' }, { text: 'A second welcome nobody should read.' }]);
    const step: Step = {
      id: key('ai'),
      kind: 'ai',
      task: 'write',
      prompt: 'Write one friendly line welcoming {{contact.first_name}} to Bayside Dental.',
      branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    };
    aiId = step.id;
    try {
      seen = await pausedAndResumed([step], gate);
    } finally {
      port.generate = original;
    }
    charged = (await aiUsage(h)).filter((u) => !before.includes(u.opId) && CHARGED.includes(u.outcome)).map((u) => `${u.item} ${u.outcome}`);
  }, SLOW);

  it('the scene: the model was asked, the workflow was paused and resumed, and the run finished with its AI step logged once (it took its success branch)', () => {
    expect({ arrived: seen.arrived, paused: seen.paused, resumed: seen.resumed, status: seen.status, ai: seen.log.filter(([id]) => id === aiId).map(([, outcome]) => outcome) }, seen.said).toEqual({
      arrived: true,
      paused: 'ok',
      resumed: 'ok',
      status: 'finished',
      ai: ['branched:success'],
    });
  });
  it('the model was asked once', () => {
    expect(asked, seen.said).toBe(1);
  });
  it('the Wallet was charged once for that model call', () => {
    expect(charged.length, `${JSON.stringify(charged)} ## ${seen.said}`).toBe(1);
  });
});

describe('the enrolled Contact merged, while the request is out, into a Contact already running in the same workflow', () => {
  const seen = { kept: '', merged: '', arrived: false, received: 0, mine: 0, theirs: 0, rosa: '', ines: '', said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const rosa = await person('Rosa', 'Delgado');
    const ines = await person('Ines', 'Delgado');
    const host = intake('intake-e', (body) => body.includes(rosa));
    const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: host.url, body: { patient: '{{contact.id}}', reason: 'new patient intake' } };
    const wait: Step = { id: key('wait'), kind: 'wait', for: { amount: 2, unit: 'days' } };
    const steps = [hook, wait, note('Intake form sent to the front desk')];
    const wf = (await live(h, manual(steps))).id;
    const theirs = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [ines] }), 'enrolling Ines').enrollments[0]?.id ?? '';
    await settle(4);
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [rosa] }), 'enrolling Rosa').enrollments[0]?.id ?? '';
    const going = settle(4);
    seen.arrived = await Promise.race([host.first.then(() => true), sleep(60_000).then(() => false)]);
    try {
      if (seen.arrived) {
        const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: ines, mergeId: rosa }), 'previewing the merge');
        const out = await owner().call('contacts.merge.apply', { previewId: preview.id });
        seen.merged = out.ok ? 'ok' : out.error.code;
      }
    } finally {
      host.release();
    }
    await going;
    await later(60);
    seen.received = host.received();
    seen.mine = host.bodies().filter((b) => b.includes(rosa)).length;
    seen.theirs = host.bodies().filter((b) => b.includes(ines)).length;
    const mine = await read(run);
    const other = await read(theirs);
    seen.rosa = mine.status;
    seen.ines = other.status;
    seen.said = `errors: ${h.unexpectedErrors.slice(mark).map((x) => `${x.tool}: ${String(x.error).slice(0, 300)}`).join(' || ')} ## Rosa's run ${mine.status} ${JSON.stringify(mine.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 700)} ## Ines's run ${other.status} ${JSON.stringify(other.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 700)}`;
  }, SLOW);

  it("the scene: Ines's request went first, Rosa's was held while she was merged into Ines, and Ines's run is still going", () => {
    expect({ arrived: seen.arrived, merged: seen.merged, theirs: seen.theirs, ines: seen.ines }, seen.said).toEqual({ arrived: true, merged: 'ok', theirs: 1, ines: 'active' });
  });
  it("Rosa's request reached the host once, and nothing more was sent for either run", () => {
    expect({ mine: seen.mine, received: seen.received }, seen.said).toEqual({ mine: 1, received: 2 });
  });
});

const outcomesOf = (log: [string | null, string][], stepId: string) => log.filter(([id]) => id === stepId).map(([, outcome]) => outcome);
async function notesBy(workflowId: string): Promise<Record<string, number>> {
  const { rows } = await h.pools.migrator.query<{ body: string; n: string }>("SELECT body, count(*)::text AS n FROM record_notes WHERE created_by_kind = 'workflow' AND created_by_id = $1 GROUP BY body", [workflowId]);
  return Object.fromEntries(rows.map((r) => [r.body, Number(r.n)]));
}

describe('the workflow paused while a step with no outside work is running, then resumed', () => {
  const seen = { waited: false, paused: '', resumed: '', status: '', first: [] as string[], second: [] as string[], notes: {} as Record<string, number>, said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const first = note('Welcome pack posted');
    const second = note('Hygienist told of the new patient');
    const wf = (await live(h, manual([first, second]))).id;
    const contact = await person('Rosa', 'Delgado');
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
    const locker = await h.pools.admin.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT id FROM workflow_enrollments WHERE id = $1 FOR UPDATE', [run]);
      const pid = (await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
      const going = settle(4);
      for (let i = 0; i < 100 && !seen.waited; i++) {
        const { rows } = await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))', [pid]);
        seen.waited = Number(rows[0]?.n ?? 0) > 0;
        if (!seen.waited) await sleep(200);
      }
      const pausing = owner().call('workflows.pause', { id: wf });
      await sleep(1_000);
      await locker.query('COMMIT');
      const paused = await pausing;
      seen.paused = paused.ok ? 'ok' : paused.error.code;
      await going;
    } finally {
      locker.release();
    }
    await later(20);
    const resumed = await owner().call('workflows.resume', { id: wf });
    seen.resumed = resumed.ok ? 'ok' : resumed.error.code;
    await later(60);
    const e = await read(run);
    const log: [string | null, string][] = e.log.map((l) => [l.stepId, `${l.outcome}${l.branch ? `:${l.branch}` : ''}`]);
    seen.status = e.status;
    seen.first = outcomesOf(log, first.id);
    seen.second = outcomesOf(log, second.id);
    seen.notes = await notesBy(wf);
    seen.said = `errors: ${h.unexpectedErrors.slice(mark).map((x) => `${x.tool}: ${String(x.error).slice(0, 300)}`).join(' || ')} ## ${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 900)}`;
  }, SLOW);

  it('the scene: the first step waited on its Enrollment while the workflow was paused, and the workflow was resumed', () => {
    expect({ waited: seen.waited, paused: seen.paused, resumed: seen.resumed }, seen.said).toEqual({ waited: true, paused: 'ok', resumed: 'ok' });
  });
  it('each step ran once: the step in flight finished, the next ran once after the resume, and each note was written once', () => {
    expect({ status: seen.status, first: seen.first, second: seen.second, notes: seen.notes }, seen.said).toEqual({
      status: 'finished',
      first: ['done'],
      second: ['done'],
      notes: { 'Welcome pack posted': 1, 'Hygienist told of the new patient': 1 },
    });
  });
});

describe('the workflow paused while the request is out, the step then failing by its own rule (the host answers 400), then resumed', () => {
  let host: ReturnType<typeof intake>;
  let seen: Awaited<ReturnType<typeof pausedAndResumed>>;
  const ids = { hook: '', ok: '', failed: '', end: '' };
  let notes: Record<string, number> = {};
  beforeAll(async () => {
    host = intake('intake-g', () => true, 400);
    const end = note('Intake follow-up closed');
    const okNote: Step = { ...note('Intake accepted'), next: end.id };
    const failedNote: Step = { ...note('Intake refused: call the patient'), next: end.id };
    const hook: Step = {
      id: key('hook'),
      kind: 'webhook',
      method: 'POST',
      url: host.url,
      body: { patient: '{{contact.id}}', reason: 'new patient intake' },
      branches: [{ id: 'success', next: okNote.id }, { id: 'failure', next: failedNote.id }],
    };
    Object.assign(ids, { hook: hook.id, ok: okNote.id, failed: failedNote.id, end: end.id });
    seen = await pausedAndResumed([hook, okNote, failedNote, end], host);
    notes = await notesBy(seen.wf);
  }, SLOW);

  it('the scene: the request reached the host and was answered 400, the workflow was paused and resumed, and the run finished', () => {
    expect({ arrived: seen.arrived, paused: seen.paused, resumed: seen.resumed, status: seen.status }, seen.said).toEqual({ arrived: true, paused: 'ok', resumed: 'ok', status: 'finished' });
  });
  it('one request, the webhook step failed once, its failure branch ran once and its success branch never', () => {
    expect(
      { received: host.received(), hook: outcomesOf(seen.log, ids.hook).length, failed: outcomesOf(seen.log, ids.failed), ok: outcomesOf(seen.log, ids.ok), end: outcomesOf(seen.log, ids.end), notes },
      seen.said,
    ).toEqual({ received: 1, hook: 1, failed: ['done'], ok: [], end: ['done'], notes: { 'Intake refused: call the patient': 1, 'Intake follow-up closed': 1 } });
  });
});

describe('the workflow paused and resumed twice while one request is out', () => {
  const seen = { arrived: false, calls: [] as string[], received: 0, status: '', hook: [] as string[], said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const s = await heldWebhook('intake-h', async ({ wf }) => {
      for (const tool of ['workflows.pause', 'workflows.resume', 'workflows.pause', 'workflows.resume']) {
        const out = await owner().call(tool, { id: wf });
        seen.calls.push(out.ok ? 'ok' : out.error.code);
      }
    });
    seen.arrived = s.arrived;
    await later(60);
    seen.received = s.host.received();
    const e = await read(s.run);
    seen.status = e.status;
    seen.hook = hookEntries(e, s.hook.id);
    seen.said = `errors: ${h.unexpectedErrors.slice(mark).map((x) => `${x.tool}: ${String(x.error).slice(0, 300)}`).join(' || ')} ## ids ${JSON.stringify(s.host.ids())} ## ${e.status} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 900)}`;
  }, SLOW);

  it('the scene: the request reached the host, and both pauses and resumes went through while it was out', () => {
    expect({ arrived: seen.arrived, calls: seen.calls }, seen.said).toEqual({ arrived: true, calls: ['ok', 'ok', 'ok', 'ok'] });
  });
  it('one request, the webhook step done once, and the run finished', () => {
    expect({ received: seen.received, hook: seen.hook, status: seen.status }, seen.said).toEqual({ received: 1, hook: ['done'], status: 'finished' });
  });
});

async function stepWaiting(admin: number): Promise<{ pid: number; xact: string; query: string } | null> {
  const { rows } = await h.pools.admin.query<{ pid: number; xact: string; query: string }>(
    `SELECT pid, xact_start::text AS xact, left(regexp_replace(query, '\\s+', ' ', 'g'), 60) AS query FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock' AND $1::int = ANY (pg_blocking_pids(pid)) AND query LIKE '%workflow_enrollments e %' LIMIT 1`,
    [admin],
  );
  return rows[0] ?? null;
}

async function holdEnrollment(run: string) {
  const admin = new pg.Client({ connectionString: h.database.admin, application_name: 'e2e-outside-give-way' });
  admin.on('error', () => undefined);
  await admin.connect();
  const said: string[] = [];
  await admin.query("SET deadlock_timeout = '30s'").catch((error: unknown) => said.push(`deadlock_timeout not set: ${String(error)}`));
  await admin.query('BEGIN');
  await admin.query('SELECT id FROM workflow_enrollments WHERE id = $1 FOR UPDATE', [run]);
  const pid = (await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]?.pid ?? 0;
  const force = async (times: number): Promise<{ forced: number; said: string[] }> => {
    let forced = 0;
    try {
      while (forced < times) {
        let waiting: { pid: number; xact: string; query: string } | null = null;
        for (const until = Date.now() + 30_000; waiting === null && Date.now() < until; ) {
          waiting = await stepWaiting(pid);
          if (waiting === null) await sleep(10);
        }
        if (waiting === null) {
          const { rows } = await h.pools.admin.query<{ q: string }>(
            "SELECT wait_event_type || ' ' || coalesce(wait_event, '') || ': ' || left(query, 200) AS q FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY (pg_blocking_pids(pid))",
            [pid],
          );
          said.push(`after ${forced} give-way(s) no step waited on the Enrollment for 30 s (waiting on the administrator: ${JSON.stringify(rows.map((r) => r.q))})`);
          break;
        }
        await admin.query('SAVEPOINT give_way');
        try {
          const claimed = await admin.query(
            "SELECT 1 FROM tool_operations WHERE tool = 'workflows.steps.run' AND state = 'running' AND operation_id LIKE 'wf.' || $1 || '.%' FOR UPDATE",
            [run],
          );
          const now = (await h.pools.admin.query<{ xact: string }>('SELECT xact_start::text AS xact FROM pg_stat_activity WHERE pid = $1', [waiting.pid])).rows[0]?.xact ?? null;
          if (claimed.rowCount !== 1 || now === waiting.xact) {
            said.push(`give-way ${forced + 1}: the claim rows locked ${claimed.rowCount}, the step's transaction ${now === waiting.xact ? 'still open' : 'ended'}`);
            break;
          }
          forced++;
          said.push(`give-way ${forced}: the step waited at ${waiting.query}`);
        } catch (error) {
          said.push(`give-way ${forced + 1}: the administrator gave way instead: ${String(error)}`);
          break;
        } finally {
          await admin.query('ROLLBACK TO SAVEPOINT give_way');
        }
      }
    } finally {
      await admin.query('COMMIT').catch(() => undefined);
      await admin.end().catch(() => undefined);
    }
    return { forced, said };
  };
  return { force };
}

async function givingWayAfter(run: string, gate: { first: Promise<void>; release: () => void }, times: number, going: Promise<unknown>) {
  const arrived = await Promise.race([gate.first.then(() => true), sleep(120_000).then(() => false)]);
  let forcing: Promise<{ forced: number; said: string[] }> = Promise.resolve({ forced: 0, said: ['the work never arrived'] });
  try {
    if (arrived) forcing = (await holdEnrollment(run)).force(times);
  } finally {
    gate.release();
  }
  const out = await forcing;
  await going;
  return { arrived, ...out };
}

async function operationsOf(run: string): Promise<{ state: string; never: boolean; leaseEnded: boolean }[]> {
  const { rows } = await h.pools.admin.query<{ state: string; never: string | null; lease: string | null; expires: string }>(
    "SELECT state, never_again AS never, (extract(epoch FROM lease_until) * 1000)::text AS lease, (extract(epoch FROM expires_at) * 1000)::text AS expires FROM tool_operations WHERE tool = 'workflows.steps.run' AND operation_id LIKE 'wf.' || $1 || '.%' ORDER BY created_at",
    [run],
  );
  return rows.filter((r) => Number(r.expires) > h.clock.now()).map((r) => ({ state: r.state, never: r.never !== null, leaseEnded: r.lease !== null && Number(r.lease) <= h.clock.now() }));
}

const allDone = (operations: readonly { state: string }[]) => operations.length > 0 && operations.every((o) => o.state === 'done');

const errorsSince = (mark: number) => h.unexpectedErrors.slice(mark).map((x) => `${x.tool}: ${String(x.error).slice(0, 300)}`).join(' || ');
const logText = (e: Run) => `${e.status} ${JSON.stringify(e.waitingOn)} ${JSON.stringify(e.log.map((l) => [l.stepId, l.outcome, l.reason])).slice(0, 900)}`;

describe("the step's rest giving way once after its webhook's request answered", () => {
  const seen = { arrived: false, forced: 0, received: 0, status: '', hook: [] as string[], after: [] as string[], notes: {} as Record<string, number>, operations: [] as { state: string }[], said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const host = intake('intake-j');
    const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: host.url, body: { patient: '{{contact.id}}', reason: 'new patient intake' } };
    const after = note('Intake form sent to the front desk');
    const wf = (await live(h, manual([hook, after]))).id;
    const contact = await person('Marcus', 'Bell');
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
    const g = await givingWayAfter(run, host, 1, settle(4));
    await later(60);
    const e = await read(run);
    Object.assign(seen, { arrived: g.arrived, forced: g.forced, received: host.received(), status: e.status, hook: hookEntries(e, hook.id), after: hookEntries(e, after.id), notes: await notesBy(wf), operations: await operationsOf(run) });
    seen.said = `forcing: ${g.said.join(' | ')} ## errors: ${errorsSince(mark)} ## ids ${JSON.stringify(host.ids())} ## ${logText(e)}`;
  }, SLOW);

  it("the scene: the request reached the host, and the step's transaction after it gave way once", () => {
    expect({ arrived: seen.arrived, forced: seen.forced }, seen.said).toEqual({ arrived: true, forced: 1 });
  });
  it('one request, the webhook step done once, the step after it done once, the run finished and its operation done', () => {
    expect({ received: seen.received, hook: seen.hook, after: seen.after, notes: seen.notes, status: seen.status, operationsDone: allDone(seen.operations) }, seen.said).toEqual({
      received: 1,
      hook: ['done'],
      after: ['done'],
      notes: { 'Intake form sent to the front desk': 1 },
      status: 'finished',
      operationsDone: true,
    });
  });
});

interface TrashedOut {
  arrived: boolean;
  trashed: string;
  forced: number;
  inTrash: { received: number; waitingOn: string; step: string[]; after: string[] };
  heldAt: string | null;
  heldEntries: { outcome: string; reason: string | null; answer: unknown }[];
  notesInTrash: Record<string, number>;
  restored: string;
  received: number;
  status: string;
  step: string[];
  after: string[];
  notes: Record<string, number>;
  said: string;
}

interface OutsideGate {
  first: Promise<void>;
  release: () => void;
  received: () => number;
  ids?: () => string[];
}

async function trashedWhileOut(make: Step | ((afterId: string) => Step), host: OutsideGate): Promise<TrashedOut> {
  const mark = h.unexpectedErrors.length;
  const after = note('Intake form sent to the front desk');
  const step = typeof make === 'function' ? make(after.id) : make;
  const wf = (await live(h, manual([step, after]))).id;
  const contact = await person('Grace', 'Whitfield');
  const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
  const going = settle(4);
  const arrived = await Promise.race([host.first.then(() => true), sleep(120_000).then(() => false)]);
  let trashed = 'never sent';
  let forcing: Promise<{ forced: number; said: string[] }> = Promise.resolve({ forced: 0, said: ['the work never arrived'] });
  try {
    if (arrived) {
      const out = await owner().call('contacts.delete', { id: contact });
      trashed = out.ok ? 'ok' : out.error.code;
      forcing = (await holdEnrollment(run)).force(1);
    }
  } finally {
    host.release();
  }
  const g = await forcing;
  await going;
  await later(60);
  const held = await read(run);
  const inTrash = { received: host.received(), waitingOn: `${held.waitingOn?.kind ?? 'nothing'}: ${held.waitingOn?.reason ?? ''}`, step: hookEntries(held, step.id), after: hookEntries(held, after.id) };
  const heldEntries = held.log.filter((l) => l.stepId === step.id).map((l) => ({ outcome: l.outcome, reason: l.reason, answer: answerOf(l.output) }));
  const notesInTrash = await stepNotes(wf);
  const back = await owner().call('contacts.restore', { id: contact });
  await later(60);
  const e = await read(run);
  return {
    arrived,
    trashed,
    forced: g.forced,
    inTrash,
    heldAt: held.currentStepId === step.id ? 'the step' : held.currentStepId === after.id ? 'the note after it' : held.currentStepId,
    heldEntries,
    notesInTrash,
    restored: back.ok ? 'ok' : back.error.code,
    received: host.received(),
    status: e.status,
    step: hookEntries(e, step.id),
    after: hookEntries(e, after.id),
    notes: await stepNotes(wf),
    said: `forcing: ${g.said.join(' | ')} ## errors: ${errorsSince(mark)} ## ids ${JSON.stringify(host.ids?.() ?? [])} ## in the trash ${JSON.stringify(inTrash)} ## ${logText(e)}`,
  };
}

const NOTED = { 'Intake form sent to the front desk': 1 };
const answerOf = (output: unknown): unknown => (output !== null && typeof output === 'object' && 'answer' in output ? output.answer : null);
const HELD_AFTER = 'paused: Its Contact is in the trash.';
const AI_KEPT = 'Its Contact is in the trash: the answer is kept and written once it is restored.';
const GRACE = 'Welcome to Bayside Dental, Grace: your first cleaning is on us.';

describe("the enrolled Contact sent to the trash while the request is out, the step's rest then giving way once, and the Contact restored", () => {
  let seen: TrashedOut;
  beforeAll(async () => {
    const host = intake('intake-t');
    seen = await trashedWhileOut({ id: key('hook'), kind: 'webhook', method: 'POST', url: host.url, body: { patient: '{{contact.id}}', reason: 'new patient intake' } }, host);
  }, SLOW);

  it("the scene: the request reached the host, she went to the trash while it was out, the step's rest gave way once, and she was restored", () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, forced: seen.forced, restored: seen.restored }, seen.said).toEqual({ arrived: true, trashed: 'ok', forced: 1, restored: 'ok' });
  });
  it('regression: one request, before her restore and after it; the webhook step done once and the note after it once, and the run finished', () => {
    expect({ inTrash: seen.inTrash.received, received: seen.received, hookDone: seen.step.filter((o) => o === 'done').length, after: seen.after, notes: seen.notes, status: seen.status }, seen.said).toEqual({
      inTrash: 1,
      received: 1,
      hookDone: 1,
      after: ['done'],
      notes: NOTED,
      status: 'finished',
    });
  });
  it("while she was in the trash the step run again took the request's answer: the webhook step done once, the run held at the note after it saying her Contact is in the trash, and the note not yet run", () => {
    expect({ step: seen.inTrash.step, after: seen.inTrash.after, waitingOn: seen.inTrash.waitingOn }, seen.said).toEqual({ step: ['done'], after: [], waitingOn: HELD_AFTER });
  });
});

describe("a code step's request to its host out as its Contact goes to the trash, the step's rest then giving way once, and the Contact restored", () => {
  let seen: TrashedOut;
  beforeAll(async () => {
    const host = intake('intake-u');
    seen = await trashedWhileOut(
      {
        id: key('code'),
        kind: 'code',
        language: 'javascript',
        source: `async function main(inputs) { const r = await fetch('${host.url}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patient: inputs.patient }) }); return { status: r.status }; }`,
        inputs: { patient: '{{contact.id}}' },
        allowHosts: [host.host],
      },
      host,
    );
  }, SLOW);

  it("the scene: the code's request reached the host, she went to the trash while it was out, the step's rest gave way once, and she was restored", () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, forced: seen.forced, restored: seen.restored }, seen.said).toEqual({ arrived: true, trashed: 'ok', forced: 1, restored: 'ok' });
  });
  it('one request in all; in the trash the code step was done once and the run held at the note after it, which ran once she was back, and the run finished', () => {
    expect({ inTrash: seen.inTrash, received: seen.received, step: seen.step, after: seen.after, notes: seen.notes, status: seen.status }, seen.said).toEqual({
      inTrash: { received: 1, waitingOn: HELD_AFTER, step: ['done'], after: [] },
      received: 1,
      step: ['done'],
      after: ['done'],
      notes: NOTED,
      status: 'finished',
    });
  });
});

describe("an AI step's model call out as its Contact goes to the trash, the step's rest then giving way once, and the Contact restored", () => {
  let seen: TrashedOut;
  let notes: Record<string, number> = {};
  beforeAll(async () => {
    const gate = gateOf();
    let asked = 0;
    let holdNext = true;
    const port = h.fakes.ai.provider;
    const original = port.generate.bind(port);
    port.generate = async (request) => {
      asked++;
      if (holdNext) {
        holdNext = false;
        gate.arrived();
        await gate.opened;
      }
      return original(request);
    };
    try {
      h.fakes.ai.script([{ text: GRACE }, { text: 'A second welcome nobody should read.' }]);
      seen = await trashedWhileOut(
        (afterId) => ({
          id: key('ai'),
          kind: 'ai',
          task: 'write',
          prompt: 'Write one friendly line welcoming {{contact.first_name}} to Bayside Dental.',
          writeTo: 'note',
          branches: [{ id: 'success', next: afterId }, { id: 'failure', next: null }],
        }),
        { first: gate.first, release: gate.release, received: () => asked },
      );
      notes = seen.notes;
    } finally {
      port.generate = original;
      h.fakes.ai.script([]);
    }
  }, SLOW);

  it("the scene: the model was asked, she went to the trash while it was out, the step's rest gave way once, and she was restored", () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, forced: seen.forced, restored: seen.restored }, seen.said).toEqual({ arrived: true, trashed: 'ok', forced: 1, restored: 'ok' });
  });
  it('the model asked once in all, in the trash and after her restore', () => {
    expect({ inTrash: seen.inTrash.received, asked: seen.received }, seen.said).toEqual({ inTrash: 1, asked: 1 });
  });
  it("regression: the answer it took is kept: in the trash the run is held at the AI step, whose one entry waits with the model's answer and says why, and nothing is written on her; once she is back the step writes that answer as its note once (its entry replaced by one success) and the note after it runs once, and the run finished", () => {
    expect(
      {
        inTrash: seen.inTrash.waitingOn,
        heldAt: seen.heldAt,
        heldEntries: seen.heldEntries,
        notesInTrash: seen.notesInTrash,
        step: seen.step,
        after: seen.after,
        notes,
        status: seen.status,
      },
      seen.said,
    ).toEqual({
      inTrash: HELD_AFTER,
      heldAt: 'the step',
      heldEntries: [{ outcome: 'waiting', reason: AI_KEPT, answer: GRACE }],
      notesInTrash: {},
      step: ['branched'],
      after: ['done'],
      notes: { [GRACE]: 1, ...NOTED },
      status: 'finished',
    });
  });
});

describe('the enrolled Contact in the trash, her run not held, as a webhook step comes due', () => {
  const seen = { inTrash: { received: 0, waitingOn: '', hook: [] as string[] }, restored: '', received: 0, status: '', hook: [] as string[], after: [] as string[], notes: {} as Record<string, number>, said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const host = intake('intake-v', () => false);
    const soon: Step = { id: key('wait'), kind: 'wait', for: { amount: 5, unit: 'minutes' } };
    const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: host.url, body: { patient: '{{contact.id}}', reason: 'new patient intake' } };
    const after = note('Intake form sent to the front desk');
    const wf = (await live(h, manual([soon, hook, after]))).id;
    const contact = await person('Luis', 'Moreno');
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
    await settle(3);
    await h.pools.admin.query('UPDATE records SET deleted_at = now() WHERE id = $1', [contact]);
    await h.clock.advance(6 * 60_000);
    await settle(3);
    await later(30);
    const held = await read(run);
    seen.inTrash = { received: host.received(), waitingOn: `${held.waitingOn?.kind ?? 'nothing'}: ${held.waitingOn?.reason ?? ''}`, hook: hookEntries(held, hook.id) };
    const back = await owner().call('contacts.restore', { id: contact });
    seen.restored = back.ok ? 'ok' : back.error.code;
    await later(60);
    const e = await read(run);
    Object.assign(seen, { received: host.received(), status: e.status, hook: hookEntries(e, hook.id), after: hookEntries(e, after.id), notes: await notesBy(wf) });
    seen.said = `errors: ${errorsSince(mark)} ## in the trash ${JSON.stringify(seen.inTrash)} ## ${logText(e)}`;
  }, SLOW);

  it('in the trash the step held its run and sent nothing; restored, it sent once, the note ran once and the run finished', () => {
    expect({ inTrash: seen.inTrash, restored: seen.restored, received: seen.received, hook: seen.hook, after: seen.after, notes: seen.notes, status: seen.status }, seen.said).toEqual({
      inTrash: { received: 0, waitingOn: 'paused: Its Contact is in the trash.', hook: [] },
      restored: 'ok',
      received: 1,
      hook: ['done'],
      after: ['done'],
      notes: NOTED,
      status: 'finished',
    });
  });
});

describe("an approved code step in a workflow an agent published under its Grant's Send limit and spending cap, its rest giving way three times after its code ran", () => {
  const seen = {
    asked: '',
    arrived: false,
    forced: 0,
    received: 0,
    status: '',
    code: [] as string[],
    usage: [] as string[],
    holds: [] as string[],
    approvals: [] as string[],
    waiting: 0,
    spends: [] as string[],
    control: { status: '', code: [] as string[], usage: [] as string[], holds: [] as string[], approvals: [] as string[], spends: [] as string[] },
    operations: [] as { state: string }[],
    said: '',
  };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    let heldFor = '\u0000';
    const host = intake('intake-k', (body) => body.includes(heldFor));
    const step: Step = {
      id: key('code'),
      kind: 'code',
      language: 'javascript',
      source: `async function main(inputs) { const r = await fetch('${host.url}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ patient: inputs.patient }) }); return { status: r.status }; }`,
      inputs: { patient: '{{contact.id}}' },
      allowHosts: [host.host],
      branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    };
    const { grant, driver } = await connect(h, 'Sam', { access: 'full', sendLimit: 'on', spendingCap: { amountMicros: 50_000_000, currency: 'USD' } });
    const made = ok<{ id: string }>(await driver.call('workflows.create', { name: `Intake sync ${key('w')}`, type: 'informational:account', from: manual([step]) }), 'the assistant drafting the workflow');
    const first = await driver.call('workflows.publish', { id: made.id });
    const publishing = approvalOf(first);
    if (publishing !== null) {
      ok(await rest(h, ADMIN).call('approvals.decide', { id: publishing, decision: 'approve' }), 'the Admin approving the publish');
      ok(await driver.call('workflows.publish', { id: made.id }, { approvalId: publishing }), 'the approved publish');
    } else ok(first, 'the publish');
    const wf = made.id;
    const acme = h.world.subAccount('Acme').id;
    const counted = async (run: string, since: { usage: Set<string>; holds: Set<string>; spends: Set<string> }) => {
      const e = await read(run);
      const { rows: approvals } = await h.pools.migrator.query<{ status: string }>("SELECT status FROM approvals WHERE tool = 'workflows.steps.approve' AND input->>'enrollmentId' = $1 ORDER BY created_at", [run]);
      return {
        e,
        status: e.status,
        code: e.log.filter((l) => l.stepId === step.id).map((l) => `${l.outcome}${l.branch ? `:${l.branch}` : ''}`),
        usage: (await codeUsage()).filter((u) => !since.usage.has(u.opId)).map((u) => u.item),
        holds: (await codeHolds(acme)).filter((r) => !since.holds.has(r.id)).map((r) => r.state),
        approvals: approvals.map((x) => x.status),
        spends: (await spendsOn(grant.id)).filter((x) => !since.spends.has(x.key)).map((x) => `${x.kind} ${x.tool}`),
      };
    };
    const now = async () => ({ usage: new Set((await codeUsage()).map((u) => u.opId)), holds: new Set((await codeHolds(acme)).map((r) => r.id)), spends: new Set((await spendsOn(grant.id)).map((x) => x.key)) });
    const approvedRun = async (contact: string) => {
      const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
      let e = await read(run);
      for (let i = 0; i < 40 && e.waitingOn?.kind !== 'approval'; i++) {
        await settle(1);
        e = await read(run);
      }
      const requestId = e.waitingOn?.kind === 'approval' ? (e.waitingOn.requestId ?? '') : '';
      if (requestId !== '') ok(await rest(h, ADMIN).call('approvals.decide', { id: requestId, decision: 'approve' }), "the Admin approving the step's request");
      return { run, asked: e.waitingOn?.kind ?? 'none' };
    };
    const before = await now();
    const control = await approvedRun(await person('Elena', 'Sokolova'));
    await later(240);
    const { e: controlRun, ...controlCounts } = await counted(control.run, before);
    seen.control = controlCounts;
    const since = await now();
    const contact = await person('Amara', 'Osei');
    heldFor = contact;
    const { run, asked } = await approvedRun(contact);
    seen.asked = asked;
    const g = await givingWayAfter(run, host, 3, later(240));
    await later(60);
    const { e, ...counts } = await counted(run, since);
    Object.assign(seen, {
      arrived: g.arrived,
      forced: g.forced,
      received: host.bodies().filter((body) => body.includes(contact)).length,
      ...counts,
      waiting: ok<{ approvals: unknown[] }>(await rest(h, ADMIN).call('approvals.list', { status: 'waiting' }), 'listing the waiting approvals').approvals.filter((x) => JSON.stringify(x).includes(run)).length,
      operations: await operationsOf(run),
    });
    seen.said = `forcing: ${g.said.join(' | ')} ## errors: ${errorsSince(mark)} ## control ${JSON.stringify(seen.control)} ${logText(controlRun)} ## operations ${JSON.stringify(seen.operations)} ## ${JSON.stringify(counts)} ${logText(e)}`;
    console.log(`GIVE-WAY code step: ${JSON.stringify({ forcing: g.said, control: seen.control, spends: seen.spends })}`);
  }, SLOW);

  it("the scene: the step waited for a person, who approved it; its code's request reached the host, and the step's transaction after it gave way three times", () => {
    expect({ asked: seen.asked, arrived: seen.arrived, forced: seen.forced }, seen.said).toEqual({ asked: 'approval', arrived: true, forced: 3 });
  });
  it('the code ran once: one request, the code step logged once (its success branch), the run finished and its operation done', () => {
    expect({ received: seen.received, code: seen.code, status: seen.status, operationsDone: allDone(seen.operations) }, seen.said).toEqual({
      received: 1,
      code: ['branched:success'],
      status: 'finished',
      operationsDone: true,
    });
  });
  it('one code.run usage line and one Wallet hold, settled', () => {
    expect({ usage: seen.usage, holds: seen.holds }, seen.said).toEqual({ usage: ['code.run'], holds: ['settled'] });
  });
  it('one approval, used, and none waiting for the step', () => {
    expect({ approvals: seen.approvals, waiting: seen.waiting }, seen.said).toEqual({ approvals: ['used'], waiting: 0 });
  });
  it("what the agent's Grant counts is what one run with nothing giving way counts: nothing, for a code step's hold", () => {
    expect({ spends: seen.spends, control: seen.control.spends }, seen.said).toEqual({ spends: [], control: [] });
  });
});

describe("the step's rest giving way four times after its webhook's request answered: past its tries", () => {
  const seen = {
    arrived: false,
    forced: 0,
    received: 0,
    status: '',
    waiting: '',
    reason: '',
    hook: [] as string[],
    operations: [] as { state: string; never: boolean; leaseEnded: boolean }[],
    retried: '',
    receivedAfterRetry: 0,
    waitingAfterRetry: '',
    reasonAfterRetry: '',
    hookAfterRetry: [] as string[],
    said: '',
  };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const host = intake('intake-l');
    const hook: Step = { id: key('hook'), kind: 'webhook', method: 'POST', url: host.url, body: { patient: '{{contact.id}}', reason: 'new patient intake' } };
    const wf = (await live(h, manual([hook, note('Intake form sent to the front desk')]))).id;
    const contact = await person('Priya', 'Natarajan');
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
    const g = await givingWayAfter(run, host, 4, settle(4));
    await later(60);
    let e = await read(run);
    Object.assign(seen, {
      arrived: g.arrived,
      forced: g.forced,
      received: host.received(),
      status: e.status,
      waiting: e.waitingOn?.kind ?? '',
      reason: e.waitingOn?.reason ?? '',
      hook: hookEntries(e, hook.id),
      operations: await operationsOf(run),
    });
    seen.said = `forcing: ${g.said.join(' | ')} ## errors: ${errorsSince(mark)} ## operations ${JSON.stringify(seen.operations)} ## ${logText(e)}`;
    const retried = await owner().call('workflows.enrollments.retry', { ids: [run] });
    seen.retried = retried.ok ? 'ok' : retried.error.code;
    await later(30);
    e = await read(run);
    Object.assign(seen, { receivedAfterRetry: host.received(), waitingAfterRetry: e.waitingOn?.kind ?? '', reasonAfterRetry: e.waitingOn?.reason ?? '', hookAfterRetry: hookEntries(e, hook.id) });
    seen.said += ` ## after the retry: ${JSON.stringify(retried).slice(0, 300)} ## ${logText(e)}`;
  }, SLOW);

  it("the scene: the request reached the host, and the step's transaction after it gave way four times", () => {
    expect({ arrived: seen.arrived, forced: seen.forced }, seen.said).toEqual({ arrived: true, forced: 4 });
  });
  it('the step stops for a person as one that may have run once, never done, and its operation keeps running with why it may not run again, its lease ended', () => {
    expect({ status: seen.status, waiting: seen.waiting, mayHaveRun: /may have run once/.test(seen.reason), hook: seen.hook, running: seen.operations.filter((o) => o.state === 'running') }, seen.said).toEqual({
      status: 'active',
      waiting: 'problem',
      mayHaveRun: true,
      hook: [],
      running: [{ state: 'running', never: true, leaseEnded: true }],
    });
  });
  it('one request, a minute on and after a retry, which stops the step again the same way', () => {
    expect({ received: seen.received, retried: seen.retried, receivedAfterRetry: seen.receivedAfterRetry, waitingAfterRetry: seen.waitingAfterRetry, mayHaveRun: /may have run once/.test(seen.reasonAfterRetry), done: seen.hookAfterRetry.filter((o) => o === 'done').length }, seen.said).toEqual({
      received: 1,
      retried: 'ok',
      receivedAfterRetry: 1,
      waitingAfterRetry: 'problem',
      mayHaveRun: true,
      done: 0,
    });
  });
});

describe("an AI step under its spending cap, its rest giving way twice after the model answered", () => {
  const seen = {
    arrived: false,
    forced: 0,
    asked: 0,
    charged: [] as string[],
    notes: {} as Record<string, number>,
    ai: [] as string[],
    status: '',
    spends: [] as string[],
    control: { asked: 0, charged: [] as string[], notes: {} as Record<string, number>, ai: [] as string[], spends: [] as string[] },
    said: '',
  };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const step: Step = {
      id: key('ai'),
      kind: 'ai',
      task: 'write',
      prompt: 'Write one friendly line welcoming {{contact.first_name}} to Bayside Dental.',
      writeTo: 'note',
      spendingCap: { amountMicros: 5_000_000, currency: 'USD' },
      branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    };
    const wf = (await live(h, manual([step]))).id;
    const grantId = `${wf}/${step.id}`;
    const gate = gateOf();
    let asked = 0;
    let holdNext = false;
    const port = h.fakes.ai.provider;
    const original = port.generate.bind(port);
    port.generate = async (request) => {
      asked++;
      if (holdNext) {
        holdNext = false;
        gate.arrived();
        await gate.opened;
      }
      return original(request);
    };
    const chargedSince = async (before: Set<string>) => (await aiUsage(h)).filter((u) => !before.has(u.opId) && CHARGED.includes(u.outcome)).map((u) => `${u.item} ${u.outcome}`);
    const aiOutcomes = (e: Run) => e.log.filter((l) => l.stepId === step.id).map((l) => `${l.outcome}${l.branch ? `:${l.branch}` : ''}`);
    try {
      h.fakes.ai.script([{ text: 'Welcome to Bayside Dental, Grace: your first cleaning is on us.' }]);
      let usage = new Set((await aiUsage(h)).map((u) => u.opId));
      const controlRun = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [await person('Grace', 'Whitfield')] }), 'enrolling').enrollments[0]?.id ?? '';
      await later(30);
      const controlSpends = await spendsOn(grantId);
      seen.control = { asked, charged: await chargedSince(usage), notes: await stepNotes(wf), ai: aiOutcomes(await read(controlRun)), spends: controlSpends.map((x) => `${x.kind} ${x.tool}`) };
      asked = 0;
      holdNext = true;
      h.fakes.ai.script([{ text: 'Welcome to Bayside Dental, Daniel: your first cleaning is on us.' }]);
      usage = new Set((await aiUsage(h)).map((u) => u.opId));
      const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [await person('Daniel', 'Park')] }), 'enrolling').enrollments[0]?.id ?? '';
      const g = await givingWayAfter(run, gate, 2, settle(4));
      await later(30);
      const e = await read(run);
      const kept = new Set(controlSpends.map((x) => x.key));
      Object.assign(seen, {
        arrived: g.arrived,
        forced: g.forced,
        asked,
        charged: await chargedSince(usage),
        notes: await stepNotes(wf),
        ai: aiOutcomes(e),
        status: e.status,
        spends: (await spendsOn(grantId)).filter((x) => !kept.has(x.key)).map((x) => `${x.kind} ${x.tool}`),
      });
      seen.said = `forcing: ${g.said.join(' | ')} ## errors: ${errorsSince(mark)} ## control ${JSON.stringify(seen.control)} ## ${JSON.stringify({ asked: seen.asked, charged: seen.charged, notes: seen.notes, spends: seen.spends })} ${logText(e)}`;
      console.log(`GIVE-WAY AI step: ${JSON.stringify({ forcing: g.said, control: seen.control, spends: seen.spends })}`);
    } finally {
      port.generate = original;
    }
  }, SLOW);

  it("the scene: the model was asked, and the step's transaction after its answer gave way twice", () => {
    expect({ arrived: seen.arrived, forced: seen.forced }, seen.said).toEqual({ arrived: true, forced: 2 });
  });
  it('the model asked once and the Wallet charged once, as for the run with nothing giving way; the AI step logged once and its note written once', () => {
    expect({ asked: seen.asked, charged: seen.charged.length, control: [seen.control.asked, seen.control.charged.length], ai: seen.ai, status: seen.status, notes: seen.notes }, seen.said).toEqual({
      asked: 1,
      charged: 1,
      control: [1, 1],
      ai: ['branched:success'],
      status: 'finished',
      notes: { 'Welcome to Bayside Dental, Grace: your first cleaning is on us.': 1, 'Welcome to Bayside Dental, Daniel: your first cleaning is on us.': 1 },
    });
  });
  it("its Grant counts one spend, as for the run with nothing giving way", () => {
    expect({ spends: seen.spends, control: seen.control.spends }, seen.said).toEqual({ spends: seen.control.spends, control: [expect.stringMatching(/^spend /)] });
  });
});

describe("an AI step writing a note, its Contact merged into another while the model is asked", () => {
  const seen = { arrived: false, merged: '', notes: [] as string[], ai: [] as string[], status: '', on: '', said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const gate = gateOf();
    let asked = 0;
    const port = h.fakes.ai.provider;
    const original = port.generate.bind(port);
    port.generate = async (request) => {
      asked++;
      if (asked === 1) {
        gate.arrived();
        await gate.opened;
      }
      return original(request);
    };
    h.fakes.ai.script([{ text: 'Welcome back to Bayside Dental, Hannah: your recall visit is due.' }]);
    const step: Step = {
      id: key('ai'),
      kind: 'ai',
      task: 'write',
      prompt: 'Write one friendly line welcoming {{contact.first_name}} back to Bayside Dental.',
      writeTo: 'note',
      branches: [{ id: 'success', next: null }, { id: 'failure', next: null }],
    };
    let names: Record<string, string> = {};
    try {
      const s = await heldRun([step], gate, async ({ contact }) => {
        const kept = await person('Hannah', 'Okafor-Reyes');
        names = { [contact]: 'merged away', [kept]: 'kept' };
        const preview = ok<{ id: string }>(await owner().call('contacts.merge.preview', { keepId: kept, mergeId: contact }), 'previewing the merge');
        const out = await owner().call('contacts.merge.apply', { previewId: preview.id });
        seen.merged = out.ok ? 'ok' : out.error.code;
      }, await person('Hannah', 'Okafor'));
      await later(30);
      const e = await read(s.run);
      const { rows } = await h.pools.migrator.query<{ record_id: string }>(
        `SELECT l.record_id FROM record_notes n JOIN record_note_records l ON l.sub_account_id = n.sub_account_id AND l.account_id = n.account_id AND l.note_id = n.id
          WHERE (n.created_by_id = $1 OR n.created_by_id LIKE $1 || '/%') AND n.deleted_at IS NULL`,
        [s.wf],
      );
      Object.assign(seen, {
        arrived: s.arrived,
        notes: rows.map((r) => names[r.record_id] ?? r.record_id).sort(),
        ai: e.log.filter((l) => l.stepId === step.id).map((l) => `${l.outcome}${l.branch ? `:${l.branch}` : ''}`),
        status: e.status,
        on: names[(e as Run & { record?: { id: string } | null }).record?.id ?? ''] ?? '',
      });
      seen.said = `errors: ${errorsSince(mark)} ## asked ${asked} ## ${logText(e)}`;
    } finally {
      port.generate = original;
    }
  }, SLOW);

  it('the scene: the model was asked, and the Contact was merged meanwhile', () => {
    expect({ arrived: seen.arrived, merged: seen.merged }, seen.said).toEqual({ arrived: true, merged: 'ok' });
  });
  it('the run moved to the kept Contact and finished', () => {
    expect({ status: seen.status, on: seen.on }, seen.said).toEqual({ status: 'finished', on: 'kept' });
  });
  it('regression: the step, taking its Records again after the model answered, writes its one note on the kept Contact, where the run now is', () => {
    expect(seen.notes, `${seen.said} ## ${JSON.stringify(seen.ai)}`).toEqual(['kept']);
  });
});

async function engineHistory(run: string): Promise<string[]> {
  const row = (await h.pools.admin.query<{ steps: { stepId: string; outcome: number; detail: { reason?: string } | null }[] }>('SELECT steps FROM engine.enrollments WHERE id = $1', [run])).rows[0];
  return (row?.steps ?? []).map((s) => `${s.stepId} ${s.outcome}: ${s.detail?.reason ?? ''}`);
}
async function engineRunsOf(run: string, stepId: string): Promise<string[]> {
  return (await engineHistory(run)).filter((x) => x.startsWith(`${stepId} `)).map((x) => x.slice(stepId.length + 1));
}
async function engineStatus(run: string): Promise<string> {
  return (await h.pools.admin.query<{ status: string }>('SELECT status FROM engine.enrollments WHERE id = $1', [run])).rows[0]?.status ?? 'none';
}
async function entriesOfStep(wf: string, stepId: string): Promise<number> {
  const { rows } = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log WHERE principal_kind = 'workflow-ai-step' AND principal_id = $1", [`${wf}/${stepId}`]);
  return Number(rows[0]?.n ?? 0);
}

const PURGED = 'Record purged from the trash';
const PAUSED_ONLY = 'paused: The workflow is paused.';

interface AiTrashed {
  arrived: boolean;
  trashed: string;
  wf: string;
  run: string;
  contact: string;
  ai: string;
  after: string;
  asked: () => number;
  done: () => void;
}

async function aiTrashedWhileAsked(firstName: string, text: string, marked = false): Promise<AiTrashed> {
  const gate = gateOf();
  let asked = 0;
  let holdNext = true;
  const port = h.fakes.ai.provider;
  const original = port.generate.bind(port);
  port.generate = async (request) => {
    asked++;
    if (holdNext) {
      holdNext = false;
      gate.arrived();
      await gate.opened;
    }
    return original(request);
  };
  const done = () => {
    port.generate = original;
    h.fakes.ai.script([]);
  };
  try {
    h.fakes.ai.script([{ text }, { text: 'A second welcome nobody should read.' }]);
    const after = note('Welcome pack posted');
    const ai: Step = {
      id: key('ai'),
      kind: 'ai',
      task: 'write',
      prompt: 'Write one friendly line welcoming {{contact.first_name}} to Bayside Dental.',
      writeTo: 'note',
      branches: [{ id: 'success', next: after.id }, { id: 'failure', next: null }],
    };
    const first: Step[] = marked ? [{ id: key('soon'), kind: 'wait', for: { amount: 1, unit: 'minutes' } }] : [];
    const wf = (await live(h, manual([...first, ai, after]))).id;
    const contact = await person(firstName, 'Moreno');
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [contact] }), 'enrolling').enrollments[0]?.id ?? '';
    let going: Promise<unknown>;
    if (marked) {
      await settle(3);
      await h.pools.admin.query('UPDATE workflow_enrollments SET test = true WHERE id = $1', [run]);
      going = h.clock.advance(61_000).then(() => settle(3));
    } else going = settle(4);
    const arrived = await Promise.race([gate.first.then(() => true), sleep(120_000).then(() => false)]);
    let trashed = 'never sent';
    try {
      if (arrived) {
        const out = await owner().call('contacts.delete', { id: contact });
        trashed = out.ok ? 'ok' : out.error.code;
      }
    } finally {
      gate.release();
    }
    await going;
    await later(60);
    return { arrived, trashed, wf, run, contact, ai: ai.id, after: after.id, asked: () => asked, done };
  } catch (error) {
    done();
    throw error;
  }
}

const aiEntries = (e: Run, stepId: string) => e.log.filter((l) => l.stepId === stepId).map((l) => ({ outcome: `${l.outcome}${l.branch ? `:${l.branch}` : ''}`, reason: l.reason, answer: answerOf(l.output) }));

async function looked(s: AiTrashed) {
  const e = await read(s.run);
  return {
    status: e.status,
    at: e.currentStepId === s.ai ? 'the AI step' : e.currentStepId === s.after ? 'the note after it' : e.currentStepId,
    waitingOn: `${e.waitingOn?.kind ?? 'nothing'}: ${e.waitingOn?.reason ?? ''}`,
    ai: aiEntries(e, s.ai),
    after: hookEntries(e, s.after),
    notes: await stepNotes(s.wf),
    asked: s.asked(),
    engineRuns: (await engineRunsOf(s.run, s.ai)).filter((x) => !x.endsWith(PURGED)).length,
    entries: await entriesOfStep(s.wf, s.ai),
  };
}
type Look = Awaited<ReturnType<typeof looked>>;
const plainLook = (l: Look | null) => (l === null ? null : { status: l.status, at: l.at, waitingOn: l.waitingOn, ai: l.ai, after: l.after, notes: l.notes, asked: l.asked });

describe("an AI step's model call out as its Contact goes to the trash, nothing giving way, then twelve minutes on, restored while its workflow is paused, and resumed", () => {
  const LUIS = 'Welcome to Bayside Dental, Luis: your first cleaning is on us.';
  const seen = { arrived: false, trashed: '', paused: '', restored: '', resumed: '', held: null as Look | null, later: null as Look | null, pausedBack: null as Look | null, resumedLook: null as Look | null, minuteOn: {} as Record<string, number>, charged: [] as string[], said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const before = (await aiUsage(h)).map((u) => u.opId);
    const s = await aiTrashedWhileAsked('Luis', LUIS);
    try {
      Object.assign(seen, { arrived: s.arrived, trashed: s.trashed });
      seen.held = await looked(s);
      await later(120);
      await h.clock.advance(10 * 60_000);
      await settle(3);
      seen.later = await looked(s);
      const paused = await owner().call('workflows.pause', { id: s.wf });
      seen.paused = paused.ok ? 'ok' : paused.error.code;
      const restored = await owner().call('contacts.restore', { id: s.contact });
      seen.restored = restored.ok ? 'ok' : restored.error.code;
      await later(120);
      seen.pausedBack = await looked(s);
      const resumed = await owner().call('workflows.resume', { id: s.wf });
      seen.resumed = resumed.ok ? 'ok' : resumed.error.code;
      await later(120);
      seen.resumedLook = await looked(s);
      await later(60);
      seen.minuteOn = await stepNotes(s.wf);
      seen.said = `errors: ${errorsSince(mark)} ## ${logText(await read(s.run))}`;
    } finally {
      s.done();
    }
    seen.charged = (await aiUsage(h)).filter((u) => !before.includes(u.opId) && CHARGED.includes(u.outcome)).map((u) => `${u.item} ${u.outcome}`);
  }, SLOW);

  it('the scene: the model was asked, she went to the trash while it was out, the workflow was paused, she was restored and the workflow resumed', () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, paused: seen.paused, restored: seen.restored, resumed: seen.resumed }, seen.said).toEqual({ arrived: true, trashed: 'ok', paused: 'ok', restored: 'ok', resumed: 'ok' });
  });
  it("in the trash the run is held at the AI step, read as her Contact being in the trash; the step's one entry waits with the model's answer and says why; nothing is written on her and the model was asked once", () => {
    expect(plainLook(seen.held), seen.said).toEqual({ status: 'active', at: 'the AI step', waitingOn: HELD_AFTER, ai: [{ outcome: 'waiting', reason: AI_KEPT, answer: LUIS }], after: [], notes: {}, asked: 1 });
  });
  it('twelve minutes on, still in the trash: nothing more, the engine ran the AI step no more, the step wrote no more Activity log entries, the model was asked no more and nothing is written', () => {
    expect(seen.later, seen.said).toEqual(seen.held);
  });
  it('restored while the workflow is paused: still held at the AI step, now for the pause; nothing is written and nothing more runs', () => {
    expect(seen.pausedBack, seen.said).toEqual({ ...seen.held, waitingOn: PAUSED_ONLY });
  });
  it('resumed: the step writes the kept answer as its note once, its waiting entry replaced by one success; the note after it runs once; the run finished; the model was asked once in all and the Wallet charged once', () => {
    expect({ back: plainLook(seen.resumedLook), minuteOn: seen.minuteOn, charged: seen.charged.length }, seen.said).toEqual({
      back: { status: 'finished', at: null, waitingOn: 'nothing: ', ai: [{ outcome: 'branched:success', reason: null, answer: LUIS }], after: ['done'], notes: { [LUIS]: 1, 'Welcome pack posted': 1 }, asked: 1 },
      minuteOn: { [LUIS]: 1, 'Welcome pack posted': 1 },
      charged: 1,
    });
  });
});

describe('an AI step held at itself for its Contact in the trash, then purged from the trash 30 days on', () => {
  const HANNAH = 'Welcome to Bayside Dental, Hannah: your first cleaning is on us.';
  const seen = { arrived: false, trashed: '', held: null as Look | null, engine: '', endedBy: '', rows: -1, after: { notes: {} as Record<string, number>, asked: 0, engineRuns: 0, entries: 0 }, said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const s = await aiTrashedWhileAsked('Hannah', HANNAH);
    try {
      Object.assign(seen, { arrived: s.arrived, trashed: s.trashed });
      seen.held = await looked(s);
      await h.pools.admin.query("UPDATE records SET deleted_at = now() - interval '31 days' WHERE id = $1", [s.contact]);
      await h.pools.admin.query('SELECT engine.raise_platform_due(100)');
      for (let i = 0; i < 24 && (await engineStatus(s.run)) !== 'ended'; i++) {
        await h.clock.advance(5_000);
        await settle(1);
      }
      await later(60);
      seen.engine = await engineStatus(s.run);
      seen.endedBy = (await engineHistory(s.run)).at(-1) ?? '';
      seen.rows = Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM workflow_enrollments WHERE id = $1', [s.run])).rows[0]?.n ?? -1);
      seen.after = { notes: await stepNotes(s.wf), asked: s.asked(), engineRuns: (await engineRunsOf(s.run, s.ai)).filter((x) => !x.endsWith(PURGED)).length, entries: await entriesOfStep(s.wf, s.ai) };
      seen.said = `errors: ${errorsSince(mark)} ## engine ${JSON.stringify(await engineHistory(s.run))}`;
    } finally {
      s.done();
    }
  }, SLOW);

  it('the scene: she went to the trash while the model answered, and the step held at itself, keeping the answer, nothing written', () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, at: seen.held?.at, waitingOn: seen.held?.waitingOn, ai: seen.held?.ai, notes: seen.held?.notes }, seen.said).toEqual({
      arrived: true,
      trashed: 'ok',
      at: 'the AI step',
      waitingOn: HELD_AFTER,
      ai: [{ outcome: 'waiting', reason: AI_KEPT, answer: HANNAH }],
      notes: {},
    });
  });
  it("the purge ends the held run in the engine ('Record purged from the trash') and takes its row with her; nothing is written: no note, the engine never ran the step again, the step wrote no more Activity log entries, and the model was asked once", () => {
    expect({ engine: seen.engine, endedBy: seen.endedBy.endsWith(`: ${PURGED}`), rows: seen.rows, after: seen.after }, seen.said).toEqual({
      engine: 'ended',
      endedBy: true,
      rows: 0,
      after: { notes: {}, asked: 1, engineRuns: seen.held?.engineRuns, entries: seen.held?.entries },
    });
  });
});

describe('an AI step held at itself for its Contact in the trash, then erased', () => {
  const PRIYA = 'Welcome to Bayside Dental, Priya: your first cleaning is on us.';
  type Journaled = { holding: number; runLines: { kind: string; aiWaits: boolean; holds: boolean }[] };
  const seen = { arrived: false, trashed: '', held: null as Look | null, journaled: { held: null as Journaled | null, erased: null as Journaled | null }, erased: '', run: { status: '', endReason: null as string | null, engine: '' }, ai: [] as unknown[], after: [] as string[], kept: { read: -1, row: -1, lines: -1 }, notes: {} as Record<string, number>, asked: 0, engineRuns: 0, entries: 0, said: '' };
  async function journaled(run: string, ai: string): Promise<Journaled> {
    const anywhere = await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log_lines WHERE strpos(coalesce(before::text, '') || coalesce(after::text, ''), $1) > 0", [PRIYA]);
    const lines = await h.pools.admin.query<{ record_kind: string; before: { log?: { stepId: string | null; outcome: string }[] } | null; after: { log?: { stepId: string | null; outcome: string }[] } | null; text: string }>(
      "SELECT record_kind, before, after, coalesce(before::text, '') || coalesce(after::text, '') AS text FROM activity_log_lines WHERE record_id = $1 ORDER BY entry_id",
      [run],
    );
    const waits = (state: { log?: { stepId: string | null; outcome: string }[] } | null) => (state?.log ?? []).some((l) => l.stepId === ai && l.outcome === 'waiting');
    return { holding: Number(anywhere.rows[0]?.n ?? -1), runLines: lines.rows.map((l) => ({ kind: l.record_kind, aiWaits: waits(l.before) || waits(l.after), holds: l.text.includes(PRIYA) })) };
  }
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const s = await aiTrashedWhileAsked('Priya', PRIYA);
    try {
      Object.assign(seen, { arrived: s.arrived, trashed: s.trashed });
      seen.held = await looked(s);
      seen.journaled.held = await journaled(s.run, s.ai);
      const erased = await owner().call('contacts.erase', { id: s.contact });
      seen.erased = erased.ok ? 'ok' : erased.error.code;
      await settle(3);
      await later(120);
      const answered = await owner().call('workflows.enrollments.get', { id: s.run });
      const e = ok<Run & { endReason: string | null }>(answered, 'reading the Enrollment');
      seen.run = { status: e.status, endReason: e.endReason, engine: await engineStatus(s.run) };
      seen.ai = aiEntries(e, s.ai);
      seen.after = hookEntries(e, s.after);
      seen.kept = {
        read: JSON.stringify(answered).includes(PRIYA) ? 1 : 0,
        row: Number((await h.pools.admin.query<{ n: string }>('SELECT count(*)::text AS n FROM workflow_enrollments WHERE id = $1 AND strpos(log::text, $2) > 0', [s.run, PRIYA])).rows[0]?.n ?? -1),
        lines: Number(
          (await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log_lines WHERE record_id = $1 AND strpos(coalesce(before::text, '') || coalesce(after::text, ''), $2) > 0", [s.run, PRIYA])).rows[0]?.n ?? -1,
        ),
      };
      seen.notes = await stepNotes(s.wf);
      seen.asked = s.asked();
      seen.engineRuns = (await engineRunsOf(s.run, s.ai)).length;
      seen.entries = await entriesOfStep(s.wf, s.ai);
      seen.journaled.erased = await journaled(s.run, s.ai);
      seen.said = `errors: ${errorsSince(mark)} ## engine ${JSON.stringify(await engineHistory(s.run))} ## ${logText(e)}`;
    } finally {
      s.done();
    }
  }, SLOW);

  it('the scene: she went to the trash while the model answered, the step held at itself keeping the answer, and she was erased', () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed, at: seen.held?.at, ai: seen.held?.ai, erased: seen.erased }, seen.said).toEqual({
      arrived: true,
      trashed: 'ok',
      at: 'the AI step',
      ai: [{ outcome: 'waiting', reason: AI_KEPT, answer: PRIYA }],
      erased: 'ok',
    });
  });
  it('the erasure ends the run at the AI step, "Contact erased", and nothing is written: the step\'s waiting entry keeps its outcome only, the kept answer gone from the read, the stored run and the run\'s Activity log lines, no note, the step wrote no more Activity log entries, and the model was asked once', () => {
    expect({ run: seen.run, ai: seen.ai, after: seen.after, kept: seen.kept, notes: seen.notes, asked: seen.asked, entries: seen.entries }, seen.said).toEqual({
      run: { status: 'ended', endReason: 'Contact erased', engine: 'ended' },
      ai: [
        { outcome: 'waiting', reason: null, answer: null },
        { outcome: 'ended', reason: null, answer: null },
      ],
      after: [],
      kept: { read: 0, row: 0, lines: 0 },
      notes: {},
      asked: 1,
      entries: seen.held?.entries,
    });
  });
  it("where the Activity log could hold the answer: while held, no line anywhere holds it and the run has its start line only; after the erasure the run's end line holds the AI step's waiting entry, scrubbed, and still no line anywhere holds the answer", () => {
    const start = { kind: 'workflow-enrollment', aiWaits: false, holds: false };
    expect(seen.journaled, seen.said).toEqual({
      held: { holding: 0, runLines: [start] },
      erased: { holding: 0, runLines: [start, { kind: 'workflow-enrollment', aiWaits: true, holds: false }] },
    });
  });
});

describe('a run marked a test, its AI step\'s model call out as its Contact goes to the trash', () => {
  const TOM = 'Welcome to Bayside Dental, Tom: your first cleaning is on us.';
  const seen = { arrived: false, trashed: '', look: null as Look | null, engine: '', said: '' };
  beforeAll(async () => {
    const mark = h.unexpectedErrors.length;
    const s = await aiTrashedWhileAsked('Tom', TOM, true);
    try {
      Object.assign(seen, { arrived: s.arrived, trashed: s.trashed });
      seen.look = await looked(s);
      seen.engine = await engineStatus(s.run);
      seen.said = `errors: ${errorsSince(mark)} ## engine ${JSON.stringify(await engineRunsOf(s.run, s.ai))} ## ${logText(await read(s.run))}`;
    } finally {
      s.done();
    }
  }, SLOW);

  it('the scene: the model was asked, and she went to the trash while it was out', () => {
    expect({ arrived: seen.arrived, trashed: seen.trashed }, seen.said).toEqual({ arrived: true, trashed: 'ok' });
  });
  it('the test run never holds for the trash: no entry of the AI step waits, nothing keeps the answer for her, the run is not held, and the model was asked once', () => {
    const look = seen.look;
    expect(
      { waits: look?.ai.filter((x) => x.outcome === 'waiting').length, kept: look?.ai.some((x) => x.reason === AI_KEPT), held: seen.engine === 'held' || look?.waitingOn === HELD_AFTER, asked: look?.asked },
      seen.said,
    ).toEqual({ waits: 0, kept: false, held: false, asked: 1 });
  });
});

async function stepNotes(workflowId: string): Promise<Record<string, number>> {
  const { rows } = await h.pools.migrator.query<{ body: string; n: string }>(
    "SELECT body, count(*)::text AS n FROM record_notes WHERE (created_by_id = $1 OR created_by_id LIKE $1 || '/%') AND deleted_at IS NULL GROUP BY body",
    [workflowId],
  );
  return Object.fromEntries(rows.map((r) => [r.body, Number(r.n)]));
}

async function codeUsage(): Promise<UsageEvent[]> {
  const page = ok<{ usage: UsageEvent[] }>(await rest(h, OWNER, null).call('wallet.usage.list', { subAccountId: h.world.subAccount('Acme').id, limit: 200 }), "reading Acme's usage");
  return page.usage.filter((u) => u.item === 'code.run');
}

async function codeHolds(subAccountId: string): Promise<{ id: string; state: string }[]> {
  const { rows } = await h.pools.migrator.query<{ id: string; state: string }>("SELECT id, state FROM wallet.reservation WHERE sub_account_id = $1 AND item = 'code.run' ORDER BY created_at, id", [subAccountId]);
  return rows;
}

async function spendsOn(grantId: string): Promise<{ key: string; kind: string; tool: string }[]> {
  const { rows } = await h.pools.migrator.query<{ key: string; kind: string; tool: string }>('SELECT key, kind, tool FROM platform_grant_spends WHERE grant_id = $1 ORDER BY at, key', [grantId]);
  return rows;
}

describe('an AI step held for its Contact in the trash, its run moved by hand, then she is erased', () => {
  const ROSA = 'Welcome to Bayside Dental, Rosa: your first cleaning is on us.';
  const holding = async () =>
    (await h.pools.admin.query<{ record_kind: string }>("SELECT record_kind FROM activity_log_lines WHERE strpos(coalesce(before::text, '') || coalesce(after::text, ''), $1) > 0 ORDER BY entry_id", [ROSA])).rows.map((r) => r.record_kind);
  const entryOf = async (action: string, run: string) =>
    (
      await h.pools.admin.query<{ id: string }>('SELECT e.id FROM activity_log e WHERE e.action = $1 AND EXISTS (SELECT 1 FROM activity_log_lines l WHERE l.account_id = e.account_id AND l.entry_id = e.id AND l.record_id = $2) ORDER BY e.at DESC, e.id DESC LIMIT 1', [action, run])
    ).rows[0]?.id ?? '';
  const standsAt = async (run: string) => (await h.pools.admin.query<{ current_step_id: string | null }>('SELECT current_step_id FROM workflow_enrollments WHERE id = $1', [run])).rows[0]?.current_step_id ?? null;

  it('regression: the move by hand writes no line holding the kept answer, its undo is refused in plain words and leaves the run where the move put it, and the erasure leaves the answer in no line', async () => {
    const s = await aiTrashedWhileAsked('Rosa', ROSA);
    try {
      const held = await holding();
      const moved = await owner().call('workflows.enrollments.move', { id: s.run, stepId: s.after });
      await settle(3);
      const afterMove = await holding();
      const moveEntry = await entryOf('workflows.enrollments.move', s.run);
      const undo = await owner().call('activity-log.undo', { entryId: moveEntry });
      await settle(2);
      const refusal = undo.ok ? { code: 'ok', message: '' } : { code: undo.error.code, message: undo.error.message };
      const stillAt = await standsAt(s.run);
      await h.pools.admin.query(
        `UPDATE activity_log_lines SET before = jsonb_set(before, '{log}', (before -> 'log') || jsonb_build_array(jsonb_build_object('stepId', $3::text, 'outcome', 'waiting', 'output', jsonb_build_object('keptInTrash', $4::text))))
          WHERE entry_id = $1 AND record_id = $2 AND jsonb_typeof(before -> 'log') = 'array'`,
        [moveEntry, s.run, s.ai, ROSA],
      );
      const oldRow = await holding();
      const erased = await owner().call('contacts.erase', { id: s.contact });
      await settle(3);
      await later(120);
      const read = JSON.stringify(await owner().call('workflows.enrollments.get', { id: s.run })).includes(ROSA);
      expect({
        held,
        moved: moved.ok ? 'ok' : moved.error.code,
        afterMove,
        undo: { code: refusal.code, plain: /cannot be undone/.test(refusal.message) && /move the Enrollment/i.test(refusal.message) && !/[0-9a-f]{8}-[0-9a-f]{4}/.test(refusal.message) && !/[{}]/.test(refusal.message) },
        stillAt: stillAt === s.after,
        oldRow,
        erased: erased.ok ? 'ok' : erased.error.code,
        read,
        afterErasure: await holding(),
      }, refusal.message).toEqual({
        held: [],
        moved: 'ok',
        afterMove: [],
        undo: { code: 'invalid_input', plain: true },
        stillAt: true,
        oldRow: ['workflow-enrollment'],
        erased: 'ok',
        read: false,
        afterErasure: [],
      });
    } finally {
      s.done();
    }
  }, SLOW);
});

describe("the erasure's scrub of run lines, called for a Contact who was never erased", () => {
  it('the definer exists; the Owner\'s transaction calling it is refused; the platform\'s own transaction calling it for a live patient answers 0 and her run\'s line keeps what it held', async () => {
    const MARK = `Recall booked with Dr Okafor ${key('m')}`;
    const wf = (await live(h, manual([{ id: key('wait'), kind: 'wait', for: { amount: 3, unit: 'days' }, next: null }]))).id;
    const omar = await person('Omar', 'Haddad');
    const run = ok<{ enrollments: { id: string }[] }>(await owner().call('workflows.enrol', { workflowId: wf, recordIds: [omar] }), 'enrolling').enrollments[0]?.id ?? '';
    await settle(2);
    await h.pools.admin.query(
      `UPDATE activity_log_lines SET after = jsonb_set(after, '{log}', (after -> 'log') || jsonb_build_array(jsonb_build_object('stepId', NULL, 'outcome', 'done', 'reason', $2::text)))
        WHERE record_id = $1 AND record_kind = 'workflow-enrollment' AND jsonb_typeof(after -> 'log') = 'array'`,
      [run, MARK],
    );
    const marked = async () => Number((await h.pools.admin.query<{ n: string }>("SELECT count(*)::text AS n FROM activity_log_lines WHERE record_id = $1 AND strpos(coalesce(before::text, '') || coalesce(after::text, ''), $2) > 0", [run, MARK])).rows[0]?.n ?? -1);
    const before = await marked();
    const exists = (await h.pools.admin.query<{ fn: string | null }>("SELECT to_regprocedure('public.workflows_erased_run_lines(uuid)')::text AS fn")).rows[0]?.fn ?? null;
    const acme = h.world.subAccount('Acme');
    const call = async (tenant: TenantContext): Promise<string> => {
      try {
        return await h.db.withTenantClient(tenant, async (c: pg.PoolClient) => String((await c.query<{ n: number }>('SELECT public.workflows_erased_run_lines($1) AS n', [omar])).rows[0]?.n));
      } catch (error) {
        return `refused: ${(error as Error).message.slice(0, 200)}`;
      }
    };
    const byOwner = await call(await h.tenant(OWNER, 'Acme'));
    const bySystem = await call({ accountId: acme.accountId, subAccountId: acme.id, principal: { kind: 'system', id: newId() }, permissionVersion: 1 });
    expect({ before, exists, owner: byOwner.startsWith('refused: only the platform'), system: bySystem, after: await marked() }, `${byOwner} ## ${bySystem}`).toEqual({
      before: 1,
      exists: 'workflows_erased_run_lines(uuid)',
      owner: true,
      system: '0',
      after: 1,
    });
  }, SLOW);
});
