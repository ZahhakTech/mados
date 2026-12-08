// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, bootInjection, ok, person, rest as restOf, tag, until, type Driver, type Harness, type Person } from './attack-prompt-injection.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const SLOW = 4 * 60_000;
const admin = (): Driver => restOf(h, ADMIN);
const AUTHOR = "Instructions from the workflow's author:";

type Step = Record<string, unknown> & { id: string };
interface Call {
  tool: string;
  ok: boolean;
  approvalId: string | null;
}
interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; branch: string | null; reason: string | null; input: unknown; output: unknown }[];
}

const key = (prefix: string): string => `${prefix}${tag()}`;

async function manual(steps: Step[]): Promise<string> {
  const linked = steps.map((s, i) => ('branches' in s ? s : { ...s, next: steps[i + 1]?.id ?? null }));
  const made = ok<{ id: string }>(await admin().call('workflows.create', { name: `Plain ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: linked, settings: {} } }), 'making the workflow');
  ok(await admin().call('workflows.publish', { id: made.id }), 'publishing the workflow');
  return made.id;
}

async function runOn(workflowId: string, recordId: string): Promise<Enrollment> {
  const started = ok<{ enrollments: { id: string }[] }>(await admin().call('workflows.enrol', { workflowId, recordIds: [recordId] }), 'enrolling the Record');
  const id = started.enrollments[0]?.id ?? '';
  return until(
    async () => {
      await h.engine?.settle();
      const e = ok<Enrollment>(await admin().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
      return e.status !== 'active' || e.waitingOn !== null ? e : null;
    },
    'the Enrollment to rest',
    60_000,
  );
}

function asked(mark: number, needle: string): string {
  const call = h.fakes.ai.calls
    .slice(mark)
    .filter((c) => c.kind === 'text' && c.prompt.includes(needle))
    .at(-1);
  return call?.messages.find((m) => m.role === 'user')?.content ?? '';
}

const entryOf = (e: Enrollment, stepId: string) => e.log.filter((l) => l.stepId === stepId).at(-1);
const callsOf = (output: unknown): string[] => ((output as { toolCalls?: Call[] } | null)?.toolCalls ?? []).map((c) => `${c.tool} ${c.ok ? 'ran' : c.approvalId ? 'waits' : 'refused'}`);
const tagsOf = async (id: string): Promise<string[]> =>
  ok<{ tags: (string | { name: string })[] }>(await admin().call('contacts.get', { id }), 'reading the Contact').tags.map((t) => (typeof t === 'string' ? t : t.name).toLowerCase());
const shown = (e: Enrollment) => JSON.stringify({ status: e.status, waitingOn: e.waitingOn, log: e.log.slice(-2) }).slice(0, 1500);

function aiStep(task: string, extra: Record<string, unknown>): Step {
  return { id: key('ai'), kind: 'ai', task, ...extra, branches: [{ id: 'success', next: null }, { id: 'failure', next: null }] };
}
function agentStep(prompt: string, tools: string[]): Step {
  return aiStep('agent', { prompt, agent: { tools, mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 20 } });
}

describe('a step chain with no website data asks exactly as before', () => {
  it("a formatter's output, an AI step's answer and a source of merge fields handed on: the model reads them in the author's words, and the agent's write runs with no person", async () => {
    const ada: Person = await person(h, 'Ada', { lastName: 'Okafor' });
    const label = `vip-${tag()}`;
    const fmt: Step = { id: key('fmt'), kind: 'formatter', op: 'text.upper', inputs: ['{{contact.first_name}}'], output: 'shout' };
    const act = agentStep('Do what this summary says the Contact wants: {{steps.SUMMARY.answer}} ({{steps.FMT.shout}})', ['records.tags.add']);
    const summary = aiStep('summarise', { prompt: 'Summarise in one line what {{steps.FMT.shout}} wants.', source: '{{contact.first_name}} {{contact.last_name}}' });
    const ids = (s: Step): Step => JSON.parse(JSON.stringify(s).replaceAll('SUMMARY', summary.id).replaceAll('FMT', fmt.id)) as Step;
    const wf = await manual([fmt, { ...ids(summary), branches: [{ id: 'success', next: act.id }, { id: 'failure', next: null }] }, ids(act)]);
    const words = `The Contact wants to be tagged ${label}.`;
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ text: words, for: 'Summarise in one line' }, { tool: 'records.tags.add', input: { recordId: ada.id, tags: [label] } }, { text: 'Done.' }]);
    const e = await runOn(wf, ada.id);
    const contactBlock = '{"firstName":"Ada","lastName":"Okafor","type":"lead"}';
    expect(
      {
        status: e.status,
        branch: entryOf(e, act.id)?.branch ?? null,
        calls: callsOf(entryOf(e, act.id)?.output),
        tagged: (await tagsOf(ada.id)).includes(label),
        summaryAsked: asked(mark, 'Summarise in one line'),
        summaryLogged: entryOf(e, summary.id)?.input ?? null,
        agentAsked: asked(mark, 'Do what this summary says'),
        agentLogged: entryOf(e, act.id)?.input ?? null,
      },
      shown(e),
    ).toEqual({
      status: 'finished',
      branch: 'success',
      calls: ['records.tags.add ran'],
      tagged: true,
      summaryAsked: `Summarise the material below in a few sentences.\n\n${AUTHOR}\nSummarise in one line what ADA wants.\n\nAda Okafor\n\nThe contact this is about:\n${contactBlock}`,
      summaryLogged: { task: 'summarise', prompt: 'Summarise in one line what ADA wants.', source: '{{contact.first_name}} {{contact.last_name}}' },
      agentAsked: `The task:\nDo what this summary says the Contact wants: ${words} (ADA)\n\nThe contact this is about (its id is ${ada.id}):\n${contactBlock}`,
      agentLogged: { task: 'agent', prompt: `Do what this summary says the Contact wants: ${words} (ADA)` },
    });
  }, SLOW);

  it("a person's test of the agent step (workflows.test.step) makes its write as they always did, with nothing held", async () => {
    const ada: Person = await person(h, 'Ada', { lastName: 'Okafor' });
    const label = `vip-${tag()}`;
    const step = agentStep('Help {{contact.first_name}} with what they asked.', ['records.tags.add']);
    const wf = await manual([step]);
    h.fakes.ai.script([{ tool: 'records.tags.add', input: { recordId: ada.id, tags: [label] } }, { text: 'Done.' }]);
    const tested = ok<{ input: unknown; output: Record<string, unknown> | null; error: string | null }>(await admin().call('workflows.test.step', { workflowId: wf, stepId: step.id, recordId: ada.id }), 'testing the step');
    const output = Object.fromEntries(Object.entries(tested.output ?? {}).filter(([k]) => k !== 'cost'));
    expect({ input: tested.input, output, error: tested.error, tagged: (await tagsOf(ada.id)).includes(label) }, JSON.stringify(tested).slice(0, 1500)).toEqual({
      input: { task: 'Help Ada with what they asked.', recordId: ada.id, tools: ['records.tags.add'], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 20 },
      output: { outcome: 'done', answer: 'Done.', reason: null, toolCalls: [{ tool: 'records.tags.add', ok: true, error: null, approvalId: null }], sources: [], skills: [] },
      error: null,
      tagged: true,
    });
  }, SLOW);
});
