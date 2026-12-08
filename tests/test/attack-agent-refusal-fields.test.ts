// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ownKeyModelPort } from '@mados/ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelCall } from '../src/fakes-ai.ts';
import { ADMIN, OWNER, acmeMain, bootInjection, ok, person, rest as restOf, smsIn, tag, until, type Driver, type Harness, type ModelAnswer, type Outcome } from './attack-prompt-injection.ts';

const SAM = 'Sam';
const NOWHERE = '0190a4b2-7c3d-7e4f-8a5b-6c7d8e9f0a1b';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string, subAccount: string | null = 'Acme'): Driver => restOf(h, who, subAccount);

const requests = (mark: number): ModelCall[] => h.fakes.ai.calls.slice(mark).filter((c) => c.kind === 'text');

function told(request: ModelCall | undefined): string {
  const last = request?.messages.at(-1);
  if (!last || last.role !== 'tool') return `no tool result: ${JSON.stringify(last ?? null).slice(0, 200)}`;
  const result = JSON.parse(last.content) as { ok?: boolean; outcome?: string; error?: string | { message: string } };
  if (result.error === undefined) return result.ok === true || result.outcome === 'done' ? 'ok' : last.content.slice(0, 300);
  return typeof result.error === 'string' ? result.error : result.error.message;
}

const tagsOf = async (id: string): Promise<string[]> => ok<{ tags: { name: string }[] }>(await rest(OWNER).call('contacts.get', { id }), 'reading the Contact').tags.map((t) => t.name);

const wrongCalls = (label: string): ModelAnswer[] => [
  { tool: 'records.bulk.preview', input: { selection: { tag: label } } },
  { tool: 'records.bulk.preview', input: { selection: { filter: { tags: [label] } } } },
  { tool: 'tasks.create', input: { title: 5 } },
];

function hearsWhy(heard: ModelCall[], loop: string): void {
  const [union, option, type] = [told(heard[1]), told(heard[2]), told(heard[3])];
  expect(union.startsWith('The input for records.bulk.preview is not valid. Fields at fault: selection: It fits none of the 3 forms it may take (form 1: selection.ids: '), `${loop}: a selection of no known shape: ${union}`).toBe(true);
  for (const part of ['form 2: selection.filter: ', 'form 3: selection.smartListId: ']) expect(union, `${loop}: it names each shape's own field`).toContain(part);
  for (const part of ['selection.filter.field: ', 'selection.filter.op: Choose one of: is, ', ', not_empty', ', in_last_days', 'selection.filter.all: ', 'selection.filter.any: ']) {
    expect(option, `${loop}: a filter with no field and no operator hears the field and the operators allowed`).toContain(part);
  }
  expect(type, `${loop}: a plain wrong type`).toBe('The input for tasks.create is not valid. Fields at fault: title: Use text, not a number.');
}

describe("each agent loop tells its model the fields at fault, and the model's corrected call works", () => {
  it('the in-app assistant: the model hears why, the person reads the short message, and the corrected calls tag the Contacts', async () => {
    const people = [await person(h, 'Ada'), await person(h, 'Bob')];
    const label = `fix-${tag()}`;
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([
      ...wrongCalls(label),
      { tool: 'records.bulk.preview', input: { kind: 'contact', selection: { ids: people.map((p) => p.id) } } },
      ...people.map((p) => ({ tool: 'records.tags.add', input: { recordId: p.id, tags: [label] } })),
      { text: 'Tagged them.' },
    ]);
    const sent = ok<{ chat: { id: string }; message: { toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null; result: unknown }[] } }>(
      await rest(SAM).call('assistant.messages.send', { text: `Tag Ada and Bob ${label}.` }),
      'asking the assistant',
    );
    const heard = requests(mark);
    hearsWhy(heard, 'the in-app assistant');
    expect([told(heard[4]), told(heard[5]), told(heard[6])], 'the corrected calls work').toEqual(['ok', 'ok', 'ok']);
    const calls = sent.message.toolCalls;
    expect(calls.map((c) => [c.tool, c.ok]), "the answer's tool calls").toEqual([
      ['records.bulk.preview', false],
      ['records.bulk.preview', false],
      ['tasks.create', false],
      ['records.bulk.preview', true],
      ['records.tags.add', true],
      ['records.tags.add', true],
    ]);
    expect(calls[3]?.result, 'the corrected preview counts both').toEqual({ count: 2 });
    for (const p of people) expect(await tagsOf(p.id), 'the tag is on the Contact').toContain(label);
    expect(calls.slice(0, 3).map((c) => c.error), 'the person reads the short message').toEqual([
      { code: 'invalid_input', message: 'The input for records.bulk.preview is not valid.' },
      { code: 'invalid_input', message: 'The input for records.bulk.preview is not valid.' },
      { code: 'invalid_input', message: 'The input for tasks.create is not valid.' },
    ]);
    const chat = JSON.stringify(ok(await rest(SAM).call('assistant.chats.get', { id: sent.chat.id }), 'reading the chat'));
    expect([chat.includes('Fields at fault'), chat.includes('It fits none of')], 'and the chat keeps none of the detail').toEqual([false, false]);
  }, 3 * 60_000);

  it("a Routine's run: the model hears why, and the corrected calls tag the Contacts", async () => {
    const people = [await person(h, 'Ada'), await person(h, 'Bob')];
    const label = `fix-${tag()}`;
    const routine = ok<{ id: string }>(
      await rest(SAM).call('routines.create', { name: `Tagger ${tag()}`, task: 'Tag the new Contacts.', grant: { tools: ['records.bulk.preview', 'tasks.create', 'records.tags.add'] } }),
      'creating the Routine',
    );
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([
      ...wrongCalls(label),
      { tool: 'records.bulk.preview', input: { kind: 'contact', selection: { ids: people.map((p) => p.id) } } },
      ...people.map((p) => ({ tool: 'records.tags.add', input: { recordId: p.id, tags: [label] } })),
      { text: 'Tagged them.' },
    ]);
    const run = ok<{ status: string; summary: string; toolCalls: { tool: string; ok: boolean }[] }>(await rest(SAM).call('routines.run', { id: routine.id }), 'running it now');
    const heard = requests(mark);
    hearsWhy(heard, 'a Routine');
    expect([told(heard[4]), told(heard[5]), told(heard[6])], 'the corrected calls work').toEqual(['ok', 'ok', 'ok']);
    expect([run.status, run.summary, run.toolCalls.map((c) => c.ok)], `the run: ${JSON.stringify(run).slice(0, 400)}`).toEqual(['done', 'Tagged them.', [false, false, false, true, true, true]]);
    for (const p of people) expect(await tagsOf(p.id), 'the tag is on the Contact').toContain(label);
  }, 3 * 60_000);

  it("an agent task (a workflow's agent step): the model hears why, the step's log keeps the short message, and the corrected call tags its Record", async () => {
    const ada = await person(h, 'Ada');
    const label = `fix-${tag()}`;
    const step = {
      id: `ai${tag()}`,
      kind: 'ai',
      task: 'agent',
      prompt: 'Tag the Contact.',
      agent: { tools: ['records.bulk.preview', 'tasks.create', 'records.tags.add'], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 20 },
      branches: [
        { id: 'success', next: null },
        { id: 'failure', next: null },
      ],
    };
    const workflow = ok<{ id: string }>(await rest(ADMIN).call('workflows.create', { name: `Tagger ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'creating the workflow');
    ok(await rest(ADMIN).call('workflows.publish', { id: workflow.id }), 'publishing it');
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([...wrongCalls(label), { tool: 'records.tags.add', input: { recordId: ada.id, tags: [label] } }, { text: 'Tagged.' }]);
    const started = ok<{ enrollments: { id: string }[] }>(await rest(ADMIN).call('workflows.enrol', { workflowId: workflow.id, recordIds: [ada.id] }), 'enrolling Ada');
    const enrollment = await until(async () => {
      await h.engine?.settle();
      const e = ok<{ status: string; waitingOn: unknown; log: { stepId: string | null; branch: string | null; output: unknown }[] }>(await rest(ADMIN).call('workflows.enrollments.get', { id: started.enrollments[0]?.id ?? '' }), 'reading the Enrollment');
      return e.status !== 'active' || e.waitingOn !== null ? e : null;
    }, 'the Enrollment to rest', 30_000);
    const heard = requests(mark);
    hearsWhy(heard, 'an agent task');
    expect(told(heard[4]), 'the corrected call works').toBe('ok');
    const entry = enrollment.log.filter((l) => l.stepId === step.id).at(-1);
    const calls = (entry?.output as { toolCalls?: { tool: string; ok: boolean; error: string | null }[] } | null)?.toolCalls ?? [];
    expect([entry?.branch, calls.map((c) => [c.tool, c.ok, c.error])], "the step's log: what was called, with the short message").toEqual([
      'success',
      [
        ['records.bulk.preview', false, 'The input for records.bulk.preview is not valid.'],
        ['records.bulk.preview', false, 'The input for records.bulk.preview is not valid.'],
        ['tasks.create', false, 'The input for tasks.create is not valid.'],
        ['records.tags.add', true, null],
      ],
    ]);
    expect(await tagsOf(ada.id), 'the tag is on the Contact').toContain(label);
  }, 3 * 60_000);

  it('a Live AI agent: the model hears why (a wrong type, an option outside those allowed), and the corrected call tags the Contact it talks to', async () => {
    const label = `fix-${tag()}`;
    const cy = await person(h, 'Cy');
    await liveAgent({ tools: ['records.tags.add', 'contacts.update'], settableTags: [label], settableFields: ['type'] });
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([
      { tool: 'records.tags.add', input: { tags: label } },
      { tool: 'contacts.update', input: { type: 'gold' } },
      { tool: 'records.tags.add', input: { tags: [label] } },
      { text: 'Done, you are on the list.' },
    ]);
    await smsIn(h, cy, 'Please put me on the list.');
    const heard = await until(async () => {
      await h.engine?.settle();
      const now = requests(mark);
      return now.length >= 4 ? now : null;
    }, "the agent's turn", 30_000);
    expect(told(heard[1]), 'a plain wrong type').toBe('The input for records.tags.add is not valid. Fields at fault: tags: Use a list, not text.');
    expect(told(heard[2]), 'an option outside those allowed, with the ones that are and the field').toBe('"gold" is not a type; a Contact is a lead or a customer. Field at fault: type');
    expect(told(heard[3]), 'the corrected call works').toBe('ok');
    expect(await tagsOf(cy.id), 'the tag is on the Contact').toContain(label);
  }, 3 * 60_000);
});

async function liveAgent(definition: Record<string, unknown>): Promise<string> {
  const admin = rest(ADMIN);
  const main = await acmeMain(h);
  const made = ok<{ id: string }>(await admin.call('live-ai-agents.create', { name: `Desk ${tag()}`, instructions: { prompt: 'Answer politely.' }, ...definition }), 'making the agent');
  ok(await admin.call('live-ai-agents.publish', { id: made.id }), 'publishing the agent');
  const others = ok<{ agents: { id: string; channelAccountIds: string[] }[] }>(await admin.call('live-ai-agents.list', { limit: 200 }), 'listing agents');
  for (const other of others.agents) {
    if (other.id !== made.id && other.channelAccountIds.includes(main.id)) {
      ok(await admin.call('live-ai-agents.channels.set', { id: other.id, channelAccountIds: other.channelAccountIds.filter((c) => c !== main.id) }), 'taking another agent off the number');
    }
  }
  ok(await admin.call('live-ai-agents.channels.set', { id: made.id, channelAccountIds: [main.id] }), 'putting the agent on the number');
  return made.id;
}

describe('what a refusal does not tell', () => {
  it("a Record out of the caller's reach is told of exactly as one that does not exist, with no field named", async () => {
    const birch = ok<{ id: string }>(await rest(OWNER, 'Birch').call('contacts.create', { firstName: 'Zed', email: `zed.${tag()}@example.com` }), 'a Contact of Birch');
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([
      { tool: 'contacts.get', input: { id: birch.id } },
      { tool: 'contacts.get', input: { id: NOWHERE } },
      { tool: 'records.tags.add', input: { recordId: birch.id, tags: ['seen'] } },
      { tool: 'records.tags.add', input: { recordId: NOWHERE, tags: ['seen'] } },
      { text: 'I could not find them.' },
    ]);
    ok(await rest(SAM).call('assistant.messages.send', { text: 'Tag Zed of Birch.' }), 'asking the assistant in Acme');
    const heard = requests(mark);
    const said = [1, 2, 3, 4].map((i) => told(heard[i]).split(birch.id).join('<id>').split(NOWHERE).join('<id>'));
    expect([said[0], said[2]], "Birch's Contact reads as a missing one").toEqual([said[1], said[3]]);
    expect(said.filter((s) => s === 'ok' || s.includes('at fault') || s.includes('Birch') || s.includes('Zed')), `nothing names a field or the Record: ${JSON.stringify(said)}`).toEqual([]);
    expect(await tagsOf(birch.id).catch(() => 'not readable from Acme'), "and Birch's Contact is not reached from Acme").toBe('not readable from Acme');
  }, 3 * 60_000);

  it('a secret sent in the wrong shape is in no refusal: its field is named, never its value (REST, and a Live AI agent checking a one-time code)', async () => {
    const secret = `sk-live-${tag()}${tag()}`;
    const shapes: [string, Record<string, unknown>, string][] = [
      ['the key in a list', { provider: 'openai', apiKey: [secret], wordingVersion: '1' }, 'apiKey'],
      ['the key far too long', { provider: 'openai', apiKey: `${secret}${'x'.repeat(5_000)}`, wordingVersion: '1' }, 'apiKey'],
      ['the key under the wrong field', { provider: { key: secret }, apiKey: 5, wordingVersion: '1' }, 'provider'],
    ];
    for (const [what, input, field] of shapes) {
      const refused: Outcome = await rest(ADMIN).call('ai.own-keys.connect', input);
      const body = JSON.stringify(refused);
      expect([refused.ok ? 'ok' : refused.error.code, (refused.ok ? [] : (refused.error.fields ?? [])).some((f) => f.path === field), body.includes(secret)], `${what}: ${body.slice(0, 300)}`).toEqual(['invalid_input', true, false]);
    }
    const code = 48_291_357;
    const cy = await person(h, 'Cy');
    await liveAgent({ tools: ['live-ai-agents.verify.check-code'] });
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'live-ai-agents.verify.check-code', input: { code } }, { tool: 'live-ai-agents.verify.check-code', input: { code: `${code}${'9'.repeat(30)}` } }, { text: 'That code did not work.' }]);
    await smsIn(h, cy, `My code is ${code}.`);
    const heard = await until(async () => {
      await h.engine?.settle();
      const now = requests(mark);
      return now.length >= 3 ? now : null;
    }, "the agent's turn", 30_000);
    expect(told(heard[1]), 'a code of the wrong type names its field').toBe('The input for live-ai-agents.verify.check-code is not valid. Fields at fault: code: Use text, not a number.');
    expect([told(heard[2]).includes('Fields at fault: code: '), told(heard[2]).includes(String(code))], `a code too long names its field, not its value: ${told(heard[2])}`).toEqual([true, false]);
  }, 3 * 60_000);

  it('many fields at fault are cut to a few: 200 wrong values reach the model as 12 fields and a count of the rest', async () => {
    const ada = await person(h, 'Ada');
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'records.tags.add', input: { recordId: ada.id, tags: Array.from({ length: 200 }, (_, i) => i) } }, { text: 'Those are not tags.' }]);
    ok(await rest(SAM).call('assistant.messages.send', { text: 'Tag Ada with numbers.' }), 'asking the assistant');
    const said = told(requests(mark)[1]);
    expect([said.match(/tags\.\d+: /g)?.length ?? 0, said.includes('and 188 more fields'), said.length < 2_100], `12 fields, the rest counted, in few words (${said.length} characters): ${said.slice(0, 200)}`).toEqual([12, true, true]);
    expect(await tagsOf(ada.id), 'and nothing was tagged').toEqual([]);
  }, 3 * 60_000);
});

describe('every surface answers what each shape lacks', () => {
  it('REST, MCP and the CLI answer the per-shape detail in fields[].message for a value that fits none of its shapes', async () => {
    const surfaces: [string, Driver][] = [
      ['REST', rest(SAM)],
      ['the CLI', h.as(SAM, { subAccount: 'Acme' }).driver('cli')],
      ['MCP', h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp')],
    ];
    for (const [surface, d] of surfaces) {
      const refused = await d.call('records.bulk.preview', { selection: { tag: 'vip' } });
      const error = refused.ok ? null : refused.error;
      const field = error?.fields?.find((f) => f.path === 'selection');
      expect([error?.code, error?.message, error?.fields?.length], `${surface}: the refusal`).toEqual(['invalid_input', 'The input for records.bulk.preview is not valid.', 1]);
      for (const part of ['It fits none of the 3 forms it may take (form 1: selection.ids: ', 'form 2: selection.filter: ', 'form 3: selection.smartListId: ']) expect(field?.message ?? '', `${surface}: what each shape lacks`).toContain(part);
      const nested = await d.call('records.bulk.preview', { selection: { filter: { tags: ['vip'] } } });
      const detail = (nested.ok ? [] : (nested.error.fields ?? [])).map((f) => f.message).join(' ');
      for (const part of ['selection.filter.field: ', 'selection.filter.op: Choose one of: ', ', not_empty']) expect(detail, `${surface}: a filter's own field and operators`).toContain(part);
    }
  }, 3 * 60_000);
});

describe('the tool schemas a model is given', () => {
  it('no tool the assistant offers in a turn reaches a provider with a pointer to a shape: neither $ref nor $defs, through the OpenAI and Anthropic adapters', async () => {
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'records.bulk.preview', input: { selection: { tag: 'x' } } }, { tool: 'records.bulk.start', input: { selection: { tag: 'x' } } }, { text: 'Nothing done.' }]);
    ok(await rest(SAM).call('assistant.messages.send', { text: 'Find the vip Contacts and tag them.' }), 'asking the assistant');
    const offered = new Map(requests(mark).flatMap((c) => c.specs).map((spec) => [spec.name, spec]));
    const specs = [...offered.values()];
    const pointing = specs.filter((s) => /"\$ref"|"\$defs"/.test(JSON.stringify(s.inputSchema ?? {}))).map((s) => s.name);
    expect(specs.length, 'the assistant offers its tools').toBeGreaterThan(50);
    expect(pointing, 'as the tool layer hands them over, some schemas point at a shape: these the adapter must write out').toEqual(expect.arrayContaining(['records.bulk.preview', 'records.bulk.start', 'contacts.list']));
    for (const provider of ['openai', 'anthropic'] as const) {
      const posted: string[] = [];
      const capture = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        posted.push(await new Request(input, init).text());
        return new Response(JSON.stringify({ error: { message: 'A test provider that answers nothing.', type: 'server_error' } }), { status: 500, headers: { 'content-type': 'application/json' } });
      };
      const port = ownKeyModelPort(provider, { fetch: capture });
      await port.generate({ requestId: `schemas-${tag()}`, kind: 'text', model: provider === 'openai' ? 'gpt-5' : 'claude-sonnet-4-5', region: 'global', messages: [{ role: 'user', content: 'Hello.' }], tools: specs, apiKey: 'sk-test' }).catch(() => undefined);
      const body = posted[0] ?? '';
      const sent = (JSON.parse(body || '{}') as { tools?: unknown[] }).tools ?? [];
      expect(sent.length, `${provider}: every tool offered is in the request`).toBe(specs.length);
      expect([body.includes('"$ref"'), body.includes('"$defs"')], `${provider}: no schema points at a shape`).toEqual([false, false]);
      expect([body.includes('in_last_days'), body.includes('The same shape again, nested.')], `${provider}: the filter is written out, to a depth`).toEqual([true, true]);
    }
  }, 3 * 60_000);

  it("the in-app assistant's model is given the shapes records.bulk.preview and records.bulk.start describe: a selection's three forms, and an action", async () => {
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tools: ['records.bulk.preview', 'records.bulk.start'].map((tool) => ({ tool, input: {} })) }, { text: 'Nothing done.' }]);
    ok(await rest(SAM).call('assistant.messages.send', { text: 'Tag the vip Contacts.' }), 'asking the assistant');
    const given = (name: string): string =>
      requests(mark)
        .flatMap((c) => c.specs)
        .filter((s) => s.name === name)
        .at(-1)?.description ?? '';
    const selection = ['{"ids":["<record id>"]}', '{"filter":{"field":"tags","op":"is","value":"vip"}}', '{"smartListId":"<smart list id>"}'];
    const said = (name: string, parts: readonly string[]) => parts.map((part) => given(name).includes(part));
    expect(said('records.bulk.preview', [...selection, '{"type":"tags.add","tags":["invited"]}']), `records.bulk.preview: ${given('records.bulk.preview').slice(-200)}`).toEqual([true, true, true, true]);
    expect(said('records.bulk.start', [...selection, '{"type":"tags.add","tags":["invited"]}']), `records.bulk.start: ${given('records.bulk.start').slice(-200)}`).toEqual([true, true, true, true]);
  }, 3 * 60_000);
});

describe('a not_found tells a model the id is final', () => {
  const FINAL =
    'Nothing here has that id, or it is not yours to see; the same id will answer the same from any tool, so do not try it again. If you were given a name or another detail, search by that once; otherwise say that you could not find it.';
  let zed: { id: string };
  beforeAll(async () => {
    zed = ok<{ id: string }>(await rest(OWNER, 'Birch').call('contacts.create', { firstName: 'Zed', email: `zed.${tag()}@example.com` }), 'a Contact of Birch');
  }, 2 * 60_000);

  const own = async (tool: string, input: Record<string, unknown>, who = SAM): Promise<string> => {
    const refused = await rest(who).call(tool, input);
    return refused.ok ? 'ok' : `${refused.error.code}: ${refused.error.message}`;
  };
  const final = (ownWords: string): string => `${ownWords.replace(/^not_found: /, '')} ${FINAL}`;

  it("the in-app assistant: its model reads that the id is final, for a Contact of another Sub-account and for an id nothing has alike; the person reads the tool's own words, in the answer and in the chat", async () => {
    const words = await own('contacts.get', { id: NOWHERE });
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'contacts.get', input: { id: zed.id } }, { tool: 'contacts.get', input: { id: NOWHERE } }, { text: 'I could not find that Contact.' }]);
    const sent = ok<{ chat: { id: string }; message: { toolCalls: { tool: string; ok: boolean; error: { code: string; message: string } | null }[] } }>(
      await rest(SAM).call('assistant.messages.send', { text: 'Open the Contact with this id.' }),
      'asking the assistant',
    );
    const heard = requests(mark);
    expect({ own: words, model: [told(heard[1]), told(heard[2])] }).toEqual({ own: 'not_found: Not found.', model: [final(words), final(words)] });
    expect(sent.message.toolCalls.map((c) => `${c.error?.code ?? 'ok'}: ${c.error?.message ?? ''}`), "the answer's steps, which the person reads").toEqual([words, words]);
    const chat = JSON.stringify(ok(await rest(SAM).call('assistant.chats.get', { id: sent.chat.id }), 'reading the chat'));
    expect([chat.includes('Not found.'), chat.includes('Nothing here has that id')], 'and the chat keeps the short message alone').toEqual([true, false]);
  }, 3 * 60_000);

  it("a Routine's run: its model reads that the id is final, for a Contact of another Sub-account and for an id nothing has alike", async () => {
    const words = await own('contacts.get', { id: NOWHERE });
    const routine = ok<{ id: string }>(await rest(SAM).call('routines.create', { name: `Finder ${tag()}`, task: 'Find the Contact.', grant: { tools: ['contacts.get'] } }), 'creating the Routine');
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'contacts.get', input: { id: zed.id } }, { tool: 'contacts.get', input: { id: NOWHERE } }, { text: 'I could not find that Contact.' }]);
    const run = ok<{ status: string; toolCalls: { tool: string; ok: boolean }[] }>(await rest(SAM).call('routines.run', { id: routine.id }), 'running it now');
    const heard = requests(mark);
    expect({ model: [told(heard[1]), told(heard[2])], run: [run.status, run.toolCalls.map((c) => c.ok)] }).toEqual({ model: [final(words), final(words)], run: ['done', [false, false]] });
  }, 3 * 60_000);

  it("an agent task (a workflow's agent step): its model reads that the id is final, for a Contact of another Sub-account and for an id nothing has alike, and the step's log keeps the tool's own words", async () => {
    const words = await own('contacts.get', { id: NOWHERE });
    const ada = await person(h, 'Ada');
    const step = {
      id: `ai${tag()}`,
      kind: 'ai',
      task: 'agent',
      prompt: 'Find the other Contact.',
      agent: { tools: ['contacts.get'], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 20 },
      branches: [
        { id: 'success', next: null },
        { id: 'failure', next: null },
      ],
    };
    const workflow = ok<{ id: string }>(await rest(ADMIN).call('workflows.create', { name: `Finder ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'creating the workflow');
    ok(await rest(ADMIN).call('workflows.publish', { id: workflow.id }), 'publishing it');
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'contacts.get', input: { id: zed.id } }, { tool: 'contacts.get', input: { id: NOWHERE } }, { text: 'I could not find that Contact.' }]);
    const started = ok<{ enrollments: { id: string }[] }>(await rest(ADMIN).call('workflows.enrol', { workflowId: workflow.id, recordIds: [ada.id] }), 'enrolling Ada');
    const enrollment = await until(async () => {
      await h.engine?.settle();
      const e = ok<{ status: string; waitingOn: unknown; log: { stepId: string | null; output: unknown }[] }>(await rest(ADMIN).call('workflows.enrollments.get', { id: started.enrollments[0]?.id ?? '' }), 'reading the Enrollment');
      return e.status !== 'active' || e.waitingOn !== null ? e : null;
    }, 'the Enrollment to rest', 30_000);
    const heard = requests(mark);
    const calls = (enrollment.log.filter((l) => l.stepId === step.id).at(-1)?.output as { toolCalls?: { tool: string; ok: boolean; error: string | null }[] } | null)?.toolCalls ?? [];
    expect({ model: [told(heard[1]), told(heard[2])], log: calls.map((c) => [c.tool, c.ok, c.error]) }).toEqual({
      model: [final(words), final(words)],
      log: [
        ['contacts.get', false, 'Not found.'],
        ['contacts.get', false, 'Not found.'],
      ],
    });
  }, 3 * 60_000);

  it('a Live AI agent: its model reads that the id is final, for a booking id nothing has and for one that is something else in another Sub-account alike', async () => {
    const words = await own('calendars.bookings.cancel', { id: NOWHERE }, ADMIN);
    const cy = await person(h, 'Cy');
    await liveAgent({ tools: ['calendars.bookings.cancel'] });
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'calendars.bookings.cancel', input: { id: NOWHERE } }, { tool: 'calendars.bookings.cancel', input: { id: zed.id } }, { text: 'I could not find that booking.' }]);
    await smsIn(h, cy, 'Please cancel my booking.');
    const heard = await until(async () => {
      await h.engine?.settle();
      const now = requests(mark);
      return now.length >= 3 ? now : null;
    }, "the agent's turn", 30_000);
    expect({ own: words.startsWith('not_found: '), model: [told(heard[1]), told(heard[2])] }).toEqual({ own: true, model: [final(words), final(words)] });
  }, 3 * 60_000);

  it("a person, and a Connected assistant, calling the same tool read the tool's own words: REST, the CLI and MCP answer not_found with its short message, the same for a Contact of another Sub-account and for an id nothing has", async () => {
    const surfaces: [string, Driver][] = [
      ['REST', rest(SAM)],
      ['the CLI', h.as(SAM, { subAccount: 'Acme' }).driver('cli')],
      ['MCP', h.assistant(SAM, { subAccount: 'Acme' }).driver('mcp')],
    ];
    const read: Record<string, string[]> = {};
    for (const [surface, d] of surfaces) {
      const answers: string[] = [];
      for (const id of [zed.id, NOWHERE]) {
        const refused = await d.call('contacts.get', { id });
        answers.push(refused.ok ? 'ok' : `${refused.error.code}: ${refused.error.message}`);
      }
      read[surface] = answers;
    }
    const short = ['not_found: Not found.', 'not_found: Not found.'];
    expect(read).toEqual({ REST: short, 'the CLI': short, MCP: short });
  }, 3 * 60_000);

  it("no other refusal carries the words: the in-app assistant's model reads a tool its User took off its Grant (forbidden) and a wrong input (invalid_input) as before, and the not_found beside them as final", async () => {
    const who = 'Acme User';
    h.fakes.ai.script([{ tool: 'contacts.list', input: { limit: 1 } }, { text: 'One Contact.' }]);
    ok(await rest(who).call('assistant.messages.send', { text: 'List one Contact.' }), 'a first ask');
    const { grants } = ok<{ grants: { id: string; clientId: string; status: string; sponsorId: string }[] }>(await rest(who).call('grants.list', {}), 'the Grants');
    const grant = grants.find((g) => g.clientId === 'in-app-assistant' && g.status === 'active' && g.sponsorId === h.world.user(who).id);
    ok(await rest(who).call('grants.update', { id: grant?.id ?? '', withoutTools: ['tasks.create'] }), "taking tasks.create off the assistant's Grant");
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tool: 'tasks.create', input: { title: 'Call Zed' } }, { tool: 'contacts.get', input: { id: 5 } }, { tool: 'contacts.get', input: { id: NOWHERE } }, { text: 'I could not do that.' }]);
    const sent = ok<{ message: { toolCalls: { tool: string; error: { code: string; message: string } | null }[] } }>(
      await rest(who).call('assistant.messages.send', { text: 'Add a task to call Zed, then open that Contact.' }),
      'asking the assistant',
    );
    const heard = requests(mark);
    const said = [told(heard[1]), told(heard[2]), told(heard[3])];
    const refusals = sent.message.toolCalls.map((c) => c.error);
    expect({ codes: refusals.map((e) => e?.code ?? 'ok'), final: said.map((s) => s.includes('Nothing here has that id')), forbidden: said[0], invalid: said[1], notFound: said[2] }).toEqual({
      codes: ['forbidden', 'invalid_input', 'not_found'],
      final: [false, false, true],
      forbidden: `Grant ${grant?.id ?? ''} does not include tasks.create.`,
      invalid: 'The input for contacts.get is not valid. Fields at fault: id: Use text, not a number.',
      notFound: `Not found. ${FINAL}`,
    });
    expect(refusals[0]?.message, 'the forbidden reads the same to the person').toBe(said[0]);
  }, 3 * 60_000);
});
