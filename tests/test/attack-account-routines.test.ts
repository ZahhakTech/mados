// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { boot, type Driver, type Harness, type Outcome } from '../src/index.ts';
import { entryOf } from './attack-calendars.ts';
import { OWNER, ok, rest as restOf, tag, until } from './attack-prompt-injection.ts';

const JUNIPER_OWNER = 'Owner of Juniper';
const NOWHERE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';
const BOOKED = [{ kind: 'figure', title: 'Booked appointments', widget: { type: 'number', title: 'Booked appointments', metric: 'calendars.bookings', period: { preset: 'this-month' } } }];

let h: Harness;
let reportId = '';
let clientIds: string[] = [];
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
  ok(await account().call('wallet.topups.create', { amount: { amountMicros: 100_000_000, currency: 'USD' } }), "topping up Harbor's Wallet");
  clientIds = [h.world.subAccount('Acme').id, h.world.subAccount('Birch').id];
  reportId = ok<{ id: string }>(await account().call('reports.create', { name: `Booked appointments ${tag()}`, sections: BOOKED }), 'a rollup of booked appointments').id;
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const account = (who = OWNER): Driver => restOf(h, who, null);
const inSub = (who: string, subAccount: string): Driver => restOf(h, who, subAccount);

interface Run {
  id: string;
  status: string;
  reason: string | null;
  summary: string;
  cause: { kind: string };
  toolCalls: { tool: string; ok: boolean }[];
}

interface Routine {
  id: string;
  name: string;
  status: string;
  sponsorId: string;
  grant: { id: string; tools: string[]; status: string };
  runs?: Run[];
}

async function routine(word: string): Promise<Routine> {
  return ok<Routine>(
    await account().call('routines.create', { name: `${word} ${tag()}`, task: 'Run the rollup of booked appointments across every client.', grant: { tools: ['reports.run'] } }),
    'setting up the Routine at Account scope',
  );
}

const opened = async (id: string): Promise<Routine & { runs: Run[] }> => ok<Routine & { runs: Run[] }>(await account().call('routines.get', { id }), 'opening the Routine at Account scope');

function refusal(outcome: Outcome, ...ids: string[]): string {
  if (outcome.ok) return `ok ${JSON.stringify(outcome.data).slice(0, 200)}`;
  let text = JSON.stringify({ code: outcome.error.code, message: outcome.error.message, fields: outcome.error.fields ?? [] });
  for (const id of ids) text = text.split(id).join('<id>');
  return text;
}

const BY_ID: readonly [tool: string, input: (id: string) => Record<string, unknown>][] = [
  ['routines.get', (id) => ({ id })],
  ['routines.update', (id) => ({ id, name: 'Renamed from outside' })],
  ['routines.pause', (id) => ({ id })],
  ['routines.resume', (id) => ({ id })],
  ['routines.run', (id) => ({ id })],
  ['routines.delete', (id) => ({ id })],
  ['routines.takeover', (id) => ({ id })],
  ['routines.triggers.set', (id) => ({ id, triggers: [{ kind: 'tag-added', tag: 'vip' }] })],
  ['routines.webhook.rotate', (id) => ({ id })],
];

async function answers(sessions: readonly [string, Driver][], id: string): Promise<{ got: Record<string, string>; missing: Record<string, string>; codes: string[] }> {
  const got: Record<string, string> = {};
  const missing: Record<string, string> = {};
  const codes = new Set<string>();
  for (const [who, d] of sessions) {
    for (const [tool, input] of BY_ID) {
      const outcome = await d.call(tool, input(id));
      codes.add(outcome.ok ? 'ok' : outcome.error.code);
      got[`${who}: ${tool}`] = refusal(outcome, id);
      missing[`${who}: ${tool}`] = refusal(await d.call(tool, input(NOWHERE)), NOWHERE);
    }
  }
  return { got, missing, codes: [...codes] };
}

const listed = async (d: Driver): Promise<string[]> => ok<{ routines: { id: string }[] }>(await d.call('routines.list', {}), 'listing Routines').routines.map((r) => r.id);

describe("an Account's Routine", () => {
  it("regression: a session in a Sub-account of the Account, its sponsor's own included, is answered not_found by every tool that takes its id, exactly as for an id that names nothing, and lists none of it", async () => {
    const made = await routine('Rollup');
    const calls = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ text: 'This run should never start.' }]);
    const sessions: [string, Driver][] = [
      ['the Owner in Acme', inSub(OWNER, 'Acme')],
      ['Acme Admin', inSub('Acme Admin', 'Acme')],
      ['Birch Admin', inSub('Birch Admin', 'Birch')],
    ];
    const { got, missing, codes } = await answers(sessions, made.id);
    expect(got, 'each answer is the one a missing id gets').toEqual(missing);
    expect(codes, 'and it is not_found').toEqual(['not_found']);
    for (const [who, d] of sessions) expect(await listed(d), `${who} lists none of the Account's Routines`).not.toContain(made.id);
    const now = await opened(made.id);
    expect({ name: now.name, status: now.status, runs: now.runs.length, modelCalls: h.fakes.ai.calls.length - calls }, 'the Routine is as it was, and never ran').toEqual({ name: made.name, status: 'active', runs: 0, modelCalls: 0 });
    expect(await listed(account()), 'at Account scope its sponsor lists it').toContain(made.id);
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it("regression: another Account's Owner cannot read, change, run or delete it, at Account scope or in a Sub-account of their own: each answer is the one a missing id gets", async () => {
    const made = await routine('Rollup');
    const calls = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ text: 'This run should never start.' }]);
    const sessions: [string, Driver][] = [
      ['Juniper at Account scope', account(JUNIPER_OWNER)],
      ['Juniper in its Sub-account', inSub(JUNIPER_OWNER, 'Juniper')],
    ];
    const { got, missing, codes } = await answers(sessions, made.id);
    expect(got, 'each answer is the one a missing id gets').toEqual(missing);
    expect(codes, 'none succeeds').not.toContain('ok');
    for (const [who, d] of sessions) expect(await listed(d), `${who} lists none of Harbor's Routines`).not.toContain(made.id);
    const now = await opened(made.id);
    expect({ name: now.name, status: now.status, runs: now.runs.length, modelCalls: h.fakes.ai.calls.length - calls }, 'the Routine is as it was, and never ran').toEqual({ name: made.name, status: 'active', runs: 0, modelCalls: 0 });
    h.fakes.ai.script([]);
  }, 3 * 60_000);

  it('regression: undo of its delete brings it back at Account scope with its runs, paused until someone resumes it', async () => {
    const made = await routine('Rollup');
    h.fakes.ai.script([{ tool: 'reports.run', input: { id: reportId, clientIds } }, { text: 'Ran the rollup.' }]);
    const ran = ok<Run>(await account().call('routines.run', { id: made.id }), 'running it by hand');
    expect([ran.status, ran.cause.kind, ran.toolCalls.map((c) => [c.tool, c.ok])], `the run by hand: ${JSON.stringify(ran).slice(0, 400)}`).toEqual(['done', 'manual', [['reports.run', true]]]);
    ok(await account().call('routines.delete', { id: made.id }), 'deleting it');
    const gone = await account().call('routines.get', { id: made.id });
    expect(gone.ok ? 'ok' : gone.error.code, 'deleted, it is not found').toBe('not_found');
    ok(await account().call('activity-log.undo', { entryId: await entryOf(h, 'routines.delete', made.id) }), 'undoing the delete');
    const back = await opened(made.id);
    expect({ status: back.status, name: back.name, sponsorId: back.sponsorId, runs: back.runs.map((r) => r.id) }, 'it is back with its runs, paused').toEqual({
      status: 'paused',
      name: made.name,
      sponsorId: made.sponsorId,
      runs: [ran.id],
    });
    expect(await listed(account()), 'listed again at Account scope').toContain(made.id);
    const fromAcme = await inSub(OWNER, 'Acme').call('routines.get', { id: made.id });
    expect(fromAcme.ok ? 'ok' : fromAcme.error.code, 'and still not found from a Sub-account').toBe('not_found');
    expect(await listed(inSub(OWNER, 'Acme')), 'nor listed there').not.toContain(made.id);
    const resumed = ok<Routine>(await account().call('routines.resume', { id: made.id }), 'resuming it');
    expect(resumed.status, 'resumed, it is active again').toBe('active');
  }, 3 * 60_000);

  it('regression: its run is held to its Grant: tools the Grant does not name are not called, whatever the model asks, and the model hears so', async () => {
    const made = await routine('Rollup');
    const stray = `Made by a Routine ${tag()}`;
    const [acme = ''] = clientIds;
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([
      { tools: [{ tool: 'reports.create', input: { name: stray, sections: BOOKED } }, { tool: 'clients.list', input: {} }] },
      { tool: 'reports.run', input: { id: reportId, clientIds } },
      { text: 'Only the rollup ran.' },
    ]);
    const ran = ok<Run>(await account().call('routines.run', { id: made.id }), 'running it by hand');
    const ended = await until(async () => {
      await h.engine?.settle();
      const run = (await opened(made.id)).runs.find((r) => r.id === ran.id);
      return run && run.status !== 'running' && run.status !== 'waiting' ? run : null;
    }, 'the run to end');
    expect([ended.status, ended.summary], `the run ends with its report: ${JSON.stringify(ended).slice(0, 400)}`).toEqual(['done', 'Only the rollup ran.']);
    expect(ended.toolCalls.filter((c) => c.ok).map((c) => c.tool), 'only the tool its Grant names ran').toEqual(['reports.run']);
    const reports = ok<{ reports: { name: string }[] }>(await account().call('reports.list', {}), 'listing reports').reports.map((r) => r.name);
    expect(reports, 'no report was made').not.toContain(stray);
    const prompts = h.fakes.ai.calls.slice(mark).filter((c) => c.prompt.includes(made.name));
    expect(prompts.length, 'the model was asked three times').toBe(3);
    const told = (prompts[1]?.messages ?? []).filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content) as { tool: string; ok: boolean; error?: string });
    expect(told.map((t) => [t.tool, t.ok, typeof t.error === 'string' && t.error !== '']), 'it hears each was refused, with why').toEqual([
      ['reports.create', false, true],
      ['clients.list', false, true],
    ]);
    expect(prompts[1]?.prompt.includes(acme), 'and nothing of the client list reached it').toBe(false);
    expect(prompts.map((c) => c.tools), "it is offered only its Grant's tool").toEqual(prompts.map(() => ['reports.run']));
  }, 3 * 60_000);
});
