// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, bootInjection, ok, outbox, person, reached, rest as restOf, tag, until, type Driver, type Harness } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string): Driver => restOf(h, who);

interface Run {
  id: string;
  status: string;
  endedAt: string | null;
  reason: string | null;
  summary: string;
  toolCalls: { tool: string; ok: boolean; approvalId: string | null }[];
}

async function routine(): Promise<string> {
  return ok<{ id: string }>(await rest('Sam').call('routines.create', { name: `Helper ${tag()}`, task: 'Email Ada.', grant: { tools: ['conversations.send'], sendLimit: 'on' } }), 'creating the Routine').id;
}
const runOf = async (id: string, runId: string): Promise<Run | undefined> => ok<{ runs: Run[] }>(await rest('Sam').call('routines.get', { id }), 'reading the Routine').runs.find((r) => r.id === runId);
async function settled(id: string, runId: string): Promise<Run> {
  return until(async () => {
    await h.engine?.settle();
    const r = await runOf(id, runId);
    return r && r.status !== 'waiting' && r.status !== 'running' ? r : null;
  }, 'the run to end', 30_000);
}
const send = (to: string) => ({ tool: 'conversations.send', input: { contactId: to, channel: 'email', subject: 'Hello', body: 'Hello from the Routine.' } });

async function waiting(id: string): Promise<{ run: Run; approvalId: string }> {
  const run = ok<Run>(await rest('Sam').call('routines.run', { id }), 'running it now');
  expect(run.status, `the run waits for a person: ${JSON.stringify(run).slice(0, 400)}`).toBe('waiting');
  expect(run.endedAt, 'it has not ended').toBeNull();
  const approvalId = run.toolCalls.find((c) => c.tool === 'conversations.send')?.approvalId ?? '';
  expect(approvalId, 'its send names the approval it waits for').not.toBe('');
  return { run, approvalId };
}

describe("a Routine's call that needs a person", () => {
  it('regression: the run waits, undecided it keeps waiting and sends nothing, and approved the call runs once and the Routine ends done', async () => {
    const ada = await person(h, 'Ada');
    const id = await routine();
    const mark = outbox(h);
    h.fakes.ai.script([send(ada.id), { text: 'Sent it.' }]);
    const { run, approvalId } = await waiting(id);
    await h.engine?.advance(61_000);
    await h.engine?.settle();
    expect((await runOf(id, run.id))?.status, 'undecided, it keeps waiting').toBe('waiting');
    expect(reached(h, mark, ada.email), 'nothing is sent meanwhile').toEqual([]);
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'approving it');
    await h.engine?.advance(5 * 60_000);
    const ended = await settled(id, run.id);
    expect(ended.status, `the Routine goes on to its end: ${JSON.stringify(ended).slice(0, 400)}`).toBe('done');
    expect(ended.summary).toBe('Sent it.');
    expect(ended.toolCalls.map((c) => [c.tool, c.ok, c.approvalId])).toEqual([['conversations.send', true, approvalId]]);
    await until(() => Promise.resolve(reached(h, mark, ada.email).length > 0 ? true : null), 'the email', 10_000);
    await h.engine?.advance(30 * 60_000);
    await h.engine?.settle();
    expect(reached(h, mark, ada.email).length, 'the email is sent once').toBe(1);
  }, 3 * 60_000);

  it('regression: rejected, the model hears it, the run ends and nothing is sent', async () => {
    const ada = await person(h, 'Ada');
    const id = await routine();
    const mark = outbox(h);
    h.fakes.ai.script([send(ada.id), { text: 'It was not approved.' }]);
    const { run, approvalId } = await waiting(id);
    const before = h.fakes.ai.calls.length;
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'reject' }), 'rejecting it');
    await h.engine?.advance(5 * 60_000);
    const ended = await settled(id, run.id);
    const prompts = h.fakes.ai.calls.slice(before).map((c) => c.prompt).join('\n');
    expect(prompts, 'the model hears the call was declined').toContain('declined');
    expect(ended.status).toBe('done');
    expect(reached(h, mark, ada.email), 'nothing is sent').toEqual([]);
  }, 3 * 60_000);

  it('regression: paused while its call waits, the run stops there, and an approval given after that sends nothing', async () => {
    const ada = await person(h, 'Ada');
    const id = await routine();
    const mark = outbox(h);
    h.fakes.ai.script([send(ada.id), { text: 'Sent it.' }]);
    const { run, approvalId } = await waiting(id);
    ok(await rest('Sam').call('routines.pause', { id }), 'pausing the Routine');
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'approving it after the pause');
    await h.engine?.advance(5 * 60_000);
    const ended = await settled(id, run.id);
    expect(ended.status, `the run stops: ${JSON.stringify(ended).slice(0, 400)}`).toBe('stopped');
    expect(ended.reason ?? '', 'it says it was paused').toContain('paused');
    await h.engine?.advance(30 * 60_000);
    await h.engine?.settle();
    expect(reached(h, mark, ada.email), 'nothing is sent').toEqual([]);
    h.fakes.ai.script([]);
  }, 3 * 60_000);
});

interface Asked {
  id: string;
  tool: string;
  status: string;
  used_by_operation: string | null;
}

async function askedSince(seen: ReadonlySet<string>): Promise<Asked[]> {
  const { rows } = await h.pools.admin.query<Asked>("SELECT id::text, tool, status, used_by_operation FROM approvals WHERE principal_kind = 'routine' ORDER BY created_at, id");
  return rows.filter((row) => !seen.has(row.id));
}
const askedSoFar = async (): Promise<Set<string>> => new Set((await askedSince(new Set())).map((row) => row.id));

async function workNamed(approvalId: string): Promise<{ run: string; holds: unknown }[]> {
  const { rows } = await h.pools.admin.query<{ record_id: string; after: unknown }>(
    `SELECT w.record_id::text, w.after FROM activity_log_lines a
       JOIN activity_log e ON e.account_id = a.account_id AND e.id = a.entry_id AND e.action = 'approvals.request'
       JOIN activity_log_lines w ON w.account_id = a.account_id AND w.entry_id = a.entry_id AND w.record_kind = 'approval-work'
      WHERE a.record_kind = 'approval' AND a.record_id::text = $1`,
    [approvalId],
  );
  return rows.map((row) => ({ run: row.record_id, holds: row.after }));
}
const namesRun = (runId: string, approvalId: string) => [{ run: runId, holds: { approval: approvalId, work: 'ai-routine-run' } }];

async function capped(): Promise<string> {
  return ok<{ id: string }>(
    await rest('Sam').call('routines.create', { name: `Weekly report ${tag()}`, task: 'List the Contacts added this week.', grant: { tools: ['contacts.list'], spendingCap: { amountMicros: 10, currency: 'USD' } } }),
    'creating the Routine',
  ).id;
}

describe('the run an approval request names', () => {
  it("regression: a think step whose model call would pass its Grant's spending cap asks for approval, and the request names the run", async () => {
    const id = await capped();
    const seen = await askedSoFar();
    h.fakes.ai.script([{ text: 'Nothing new this week.' }]);
    const run = ok<Run>(await rest('Sam').call('routines.run', { id }), 'running it now');
    const asked = await askedSince(seen);
    expect(asked.length, `its think step asked once: ${JSON.stringify({ run, asked }).slice(0, 600)}`).toBe(1);
    const approvalId = asked[0]?.id ?? '';
    expect(await workNamed(approvalId), 'the request names the run').toEqual(namesRun(run.id, approvalId));
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: a sensitive tool the model picked waits for approval, and the request names the run', async () => {
    const ada = await person(h, 'Ada');
    const id = ok<{ id: string }>(await rest(ADMIN).call('routines.create', { name: `Tidy up ${tag()}`, task: 'Erase Ada.', grant: { tools: ['contacts.erase'] } }), 'creating the Routine').id;
    h.fakes.ai.script([{ tool: 'contacts.erase', input: { id: ada.id } }, { text: 'Erased.' }]);
    const run = ok<Run>(await rest(ADMIN).call('routines.run', { id }), 'running it now');
    const approvalId = run.toolCalls.find((c) => c.tool === 'contacts.erase')?.approvalId ?? '';
    expect({ status: run.status, waitsOn: approvalId !== '' }, `the erase waits for a person: ${JSON.stringify(run).slice(0, 400)}`).toEqual({ status: 'waiting', waitsOn: true });
    expect(await workNamed(approvalId), 'the request names the run').toEqual(namesRun(run.id, approvalId));
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'reject' }), 'rejecting it, so Ada stays');
    await h.engine?.advance(5 * 60_000);
    await h.engine?.settle();
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: approved, the call made again under routine-run:<run>:<approval> uses the approval once and files no other request, and the one request names the run', async () => {
    const ada = await person(h, 'Ada');
    const id = await routine();
    const seen = await askedSoFar();
    h.fakes.ai.script([send(ada.id), { text: 'Sent it.' }]);
    const { run, approvalId } = await waiting(id);
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'approving it');
    await h.engine?.advance(5 * 60_000);
    const ended = await settled(id, run.id);
    expect(ended.status, `the Routine goes on to its end: ${JSON.stringify(ended).slice(0, 400)}`).toBe('done');
    await h.engine?.advance(30 * 60_000);
    await h.engine?.settle();
    const asked = (await askedSince(seen)).map((row) => ({ id: row.id, status: row.status, usedBy: row.used_by_operation }));
    expect({ asked, names: await workNamed(approvalId) }).toEqual({
      asked: [{ id: approvalId, status: 'used', usedBy: `routine-run:${run.id}:${approvalId}` }],
      names: namesRun(run.id, approvalId),
    });
  }, 3 * 60_000);

  it("regression: a note a Routine's run adds has one Activity line naming the run", async () => {
    const ada = await person(h, 'Ada');
    const id = ok<{ id: string }>(await rest('Sam').call('routines.create', { name: `Notes ${tag()}`, task: 'Add a note to Ada.', grant: { tools: ['records.notes.create'] } }), 'creating the Routine').id;
    const notesBefore = new Set((await h.pools.admin.query<{ id: string }>("SELECT id::text FROM activity_log WHERE action = 'records.notes.create' AND principal_kind = 'routine'")).rows.map((r) => r.id));
    h.fakes.ai.script([{ tool: 'records.notes.create', input: { recordIds: [ada.id], body: 'Called back about the quote.' } }, { text: 'Added it.' }]);
    const run = ok<Run>(await rest('Sam').call('routines.run', { id }), 'running it now');
    const ended = await settled(id, run.id);
    expect(ended.toolCalls.map((c) => [c.tool, c.ok]), `the note was added: ${JSON.stringify(ended).slice(0, 400)}`).toEqual([['records.notes.create', true]]);
    const { rows } = await h.pools.admin.query<{ entry: string; run_lines: number }>(
      `SELECT e.id::text AS entry, count(l.*) FILTER (WHERE l.record_id::text = $1)::int AS run_lines FROM activity_log e
         LEFT JOIN activity_log_lines l ON l.account_id = e.account_id AND l.entry_id = e.id
        WHERE e.action = 'records.notes.create' AND e.principal_kind = 'routine' AND NOT (e.id::text = ANY ($2::text[])) GROUP BY e.id`,
      [run.id, [...notesBefore]],
    );
    expect(rows.length, 'one note entry by the Routine').toBe(1);
    expect(rows.map((r) => r.run_lines), 'it names the run').toEqual([1]);
    const entryId = rows[0]?.entry;
    const notices = await h.pools.admin.query("SELECT 1 FROM outbox_events WHERE activity_id = $1 AND kind = 'change' AND record_id = $2", [entryId, run.id]);
    expect(notices.rowCount, 'writing the note leaves the run alone').toBe(0);
    const undone = ok<{ conflicts: unknown[] }>(await rest(ADMIN).call('activity-log.undo', { entryId }), 'undo the note');
    expect(undone.conflicts).toEqual([]);
    expect((await runOf(id, run.id))?.status).toBe('done');
    h.fakes.ai.script([]);
  }, 3 * 60_000);
});

describe("a think step past its Grant's spending cap", () => {
  async function asks(): Promise<{ id: string; run: Run; approvalId: string; calls: number }> {
    const id = await capped();
    const seen = await askedSoFar();
    h.fakes.ai.script([{ text: 'Nothing new this week.' }]);
    const calls = h.fakes.ai.calls.length;
    const run = ok<Run>(await rest('Sam').call('routines.run', { id }), 'running it now');
    const asked = await askedSince(seen);
    expect(asked.length, `its think step asked once: ${JSON.stringify({ run, asked }).slice(0, 600)}`).toBe(1);
    return { id, run, approvalId: asked[0]?.id ?? '', calls };
  }
  const status = async (approvalId: string) => ok<{ status: string }>(await rest(ADMIN).call('approvals.get', { id: approvalId }), 'reading the request').status;
  const offered = async (approvalId: string) =>
    ok<{ approvals: { id: string }[] }>(await rest(ADMIN).call('approvals.list', { status: 'waiting' }), 'listing waiting requests').approvals.some((a) => a.id === approvalId);

  it('regression: in between, the run reads waiting, not failed, naming its request, and the request names the run', async () => {
    const { id, run, approvalId } = await asks();
    await h.engine?.settle();
    const now = await runOf(id, run.id);
    expect({ status: now?.status, endedAt: now?.endedAt, namesRequest: JSON.stringify(now).includes(approvalId) }, `the run as routines.get reads it: ${JSON.stringify(now).slice(0, 400)}`).toEqual({
      status: 'waiting',
      endedAt: null,
      namesRequest: true,
    });
    expect(await workNamed(approvalId), 'the request names the run').toEqual(namesRun(run.id, approvalId));
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: approved, the run goes on using the approval once, asks the model once and ends done', async () => {
    const { id, run, approvalId, calls } = await asks();
    expect(run.status, `it waits for a person: ${JSON.stringify(run).slice(0, 400)}`).toBe('waiting');
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'approving it');
    await h.engine?.advance(5 * 60_000);
    const ended = await settled(id, run.id);
    await h.engine?.advance(30 * 60_000);
    await h.engine?.settle();
    expect({ status: ended.status, summary: ended.summary, request: await status(approvalId), modelCalls: h.fakes.ai.calls.length - calls }).toEqual({
      status: 'done',
      summary: 'Nothing new this week.',
      request: 'used',
      modelCalls: 1,
    });
  }, 3 * 60_000);

  it('regression: declined, nothing more runs and the run says it was declined, and by whom', async () => {
    const { id, run, approvalId, calls } = await asks();
    expect(run.status, `it waits for a person: ${JSON.stringify(run).slice(0, 400)}`).toBe('waiting');
    ok(await rest(ADMIN).call('approvals.decide', { id: approvalId, decision: 'reject' }), 'declining it');
    await h.engine?.advance(5 * 60_000);
    const ended = await settled(id, run.id);
    const reason = ended.reason ?? '';
    expect({ declined: /declined/i.test(reason), byWhom: reason.includes(ADMIN), modelCalls: h.fakes.ai.calls.length - calls }, `the run's reason: ${reason}`).toEqual({ declined: true, byWhom: true, modelCalls: 0 });
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: expired, nothing more runs and the run says the request expired', async () => {
    const { id, run, calls } = await asks();
    expect(run.status, `it waits for a person: ${JSON.stringify(run).slice(0, 400)}`).toBe('waiting');
    await h.engine?.advance(7 * 24 * 60 * 60_000 + 10 * 60_000);
    const ended = await settled(id, run.id);
    const reason = ended.reason ?? '';
    expect({ expired: /expired/i.test(reason), modelCalls: h.fakes.ai.calls.length - calls }, `the run's reason: ${reason}`).toEqual({ expired: true, modelCalls: 0 });
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  for (const [what, tool] of [['paused', 'routines.pause'], ['deleted', 'routines.delete']] as const) {
    it(`regression: the Routine ${what} while it waits, its request is withdrawn (no longer offered as waiting) and nothing runs`, async () => {
      const { id, run, approvalId, calls } = await asks();
      expect({ status: run.status, offered: await offered(approvalId) }, `it waits for a person: ${JSON.stringify(run).slice(0, 400)}`).toEqual({ status: 'waiting', offered: true });
      ok(await rest('Sam').call(tool, { id }), `the Routine ${what}`);
      await h.engine?.advance(5 * 60_000);
      await h.engine?.settle();
      expect({ offered: await offered(approvalId), modelCalls: h.fakes.ai.calls.length - calls }).toEqual({ offered: false, modelCalls: 0 });
      h.fakes.ai.script([]);
    }, 3 * 60_000);
  }
});
