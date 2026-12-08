// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, OWNER, bootInjection, ok, person, rest as restOf, tag, until, type Driver, type Harness } from './attack-prompt-injection.ts';

const DAY = 24 * 60 * 60_000;
const TOOLS = ['workflows.create', 'workflows.update'] as const;

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const rest = (who: string): Driver => restOf(h, who);

interface Definition {
  format: number;
  triggers: { id: string; kind: string; options: { tag?: string }; start: string }[];
  steps: ({ id: string; kind: string; next: string | null } & Record<string, unknown>)[];
  settings: Record<string, unknown>;
}

function objectsIn(text: string): string[] {
  const found: string[] = [];
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let quoted = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (quoted) {
        if (c === '\\') i++;
        else if (c === '"') quoted = false;
      } else if (c === '"') quoted = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) {
        found.push(text.slice(start, i + 1));
        break;
      }
    }
  }
  return found;
}

function examplesIn(description: string): Definition[] {
  const whole: Definition[] = [];
  for (const text of objectsIn(description)) {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    const d = value as Partial<Definition> | null;
    if (d !== null && typeof d === 'object' && typeof d.format === 'number' && Array.isArray(d.triggers) && Array.isArray(d.steps)) whole.push(d as Definition);
  }
  return whole;
}

function described(name: string): string {
  const tool = h.registry.get(name);
  if (!tool) throw new Error(`${name} is not registered`);
  return tool.description;
}

function typesNamed(description: string): string[] {
  const sentence = /type is ("[^.]*?)(?:: |\. )/.exec(description)?.[1] ?? '';
  return [...sentence.matchAll(/"([^"]+)"/g)].map((m) => m[1] ?? '');
}

const tagsOf = async (id: string): Promise<string[]> => ok<{ tags: { name: string }[] }>(await rest(OWNER).call('contacts.get', { id }), 'reading the Contact').tags.map((t) => t.name);

describe("the worked example in the workflow tools' descriptions", () => {
  it('is one definition, the same in workflows.create and workflows.update, and it creates, validates with no problem, publishes and runs as written', async () => {
    const [inCreate, inUpdate] = TOOLS.map((name) => examplesIn(described(name)));
    expect([inCreate?.length, inUpdate?.length], 'each description holds one whole definition that parses').toEqual([1, 1]);
    const example = inCreate?.[0];
    if (!example) throw new Error('no example');
    expect(inUpdate?.[0], 'the same example in both').toEqual(example);
    const trigger = example.triggers[0];
    const last = example.steps.at(-1);
    const [starts] = [trigger?.options.tag ?? ''];
    const adds = ((last?.['tags'] as string[] | undefined) ?? [])[0] ?? '';
    expect([trigger?.kind, starts !== '', last?.kind, adds !== ''], `the example starts on a tag and ends adding one: ${JSON.stringify(example)}`).toEqual(['tag.added', true, 'tags', true]);
    const type = typesNamed(described('workflows.create')).find((t) => /^informational:[a-z0-9-]+$/.test(t)) ?? '';

    const admin = rest(ADMIN);
    const made = ok<{ id: string; status: string }>(await admin.call('workflows.create', { name: `From the description ${tag()}`, type, from: example }), "creating a workflow from the description's example");
    expect(ok<{ problems: unknown[] }>(await admin.call('workflows.validate', { id: made.id }), 'validating it').problems, 'it validates with no problem').toEqual([]);

    const blank = ok<{ id: string }>(await admin.call('workflows.create', { name: `Blank ${tag()}`, type }), 'a blank draft');
    ok(await admin.call('workflows.update', { id: blank.id, definition: example }), "giving the blank draft the description's example");
    expect(ok<{ problems: unknown[] }>(await admin.call('workflows.validate', { id: blank.id }), 'validating it').problems, 'and it validates with no problem there').toEqual([]);

    const published = ok<{ workflow: { status: string } }>(await admin.call('workflows.publish', { id: made.id }), 'publishing it');
    expect(published.workflow.status).toBe('published');
    const ada = await person(h, 'Ada');
    ok(await admin.call('records.tags.add', { recordId: ada.id, tags: [starts] }), `adding the tag ${starts} to Ada`);
    await until(async () => {
      await h.engine?.settle();
      const list = ok<{ enrollments: { workflowId: string }[] }>(await admin.call('workflows.enrollments.list', { workflowId: made.id }), 'listing its Enrollments');
      return list.enrollments.length > 0 ? true : null;
    }, 'Ada being enrolled', 30_000);
    await h.clock.advance(DAY);
    await h.engine?.settle();
    expect(await tagsOf(ada.id), 'a day on, the second tag is not there yet').not.toContain(adds);
    await h.clock.advance(DAY + 60 * 60_000);
    const tags = await until(async () => {
      await h.engine?.settle();
      const now = await tagsOf(ada.id);
      return now.includes(adds) ? now : null;
    }, `the tag ${adds} on Ada two days on`, 30_000);
    expect(tags, 'two days on, Ada has both tags').toEqual(expect.arrayContaining([starts, adds]));
  }, 4 * 60_000);

  it('the types the description names are each accepted, and a type it does not name is refused in the same words', async () => {
    const named = typesNamed(described('workflows.create'));
    const category = named.find((t) => /^informational:[a-z0-9-]+$/.test(t)) ?? '';
    const values = [...new Set(named.map((t) => (t.includes('<') ? category : t)))];
    expect([named.length >= 2, category !== ''], `the description names the types: ${JSON.stringify(named)}`).toEqual([true, true]);
    const admin = rest(ADMIN);
    for (const type of values) {
      const made = await admin.call('workflows.create', { name: `Typed ${tag()}`, type });
      expect(made.ok ? (made.data as { type: string }).type : JSON.stringify(made.error), `the type "${type}" the description names is accepted`).toBe(type);
    }
    const refused = await admin.call('workflows.create', { name: `Typed ${tag()}`, type: 'newsletter' });
    const error = refused.ok ? null : refused.error;
    expect([error?.code, error?.fields?.map((f) => f.path)], `a type it does not name is refused at type: ${JSON.stringify(refused).slice(0, 300)}`).toEqual(['invalid_input', ['type']]);
    for (const type of named) expect(error?.message ?? '', 'the refusal names each type the description names').toContain(type);
    const draft = ok<{ id: string }>(await admin.call('workflows.create', { name: `Typed ${tag()}`, type: category }), 'a draft');
    const changed = await admin.call('workflows.update', { id: draft.id, type: 'newsletter' });
    expect(changed.ok ? 'ok' : changed.error.message, 'and workflows.update refuses it in the same words').toBe(error?.message);
  }, 3 * 60_000);
});

describe('the example as each model is given it', () => {
  const given = (mark: number, name: string): string | undefined =>
    h.fakes.ai.calls
      .slice(mark)
      .flatMap((c) => c.specs)
      .filter((s) => s.name === name)
      .at(-1)?.description;

  it("a Routine's model and an agent task's are given the description with its example whole", async () => {
    const example = examplesIn(described('workflows.create'))[0];
    const routine = ok<{ id: string }>(await rest(ADMIN).call('routines.create', { name: `Builder ${tag()}`, task: 'Build a workflow.', grant: { tools: [...TOOLS] } }), 'creating the Routine');
    let mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ text: 'Nothing to build.' }]);
    ok(await rest(ADMIN).call('routines.run', { id: routine.id }), 'running it');
    for (const name of TOOLS) expect(examplesIn(given(mark, name) ?? ''), `a Routine's model: ${name}`).toEqual([example]);

    const step = { id: `ai${tag()}`, kind: 'ai', task: 'agent', prompt: 'Build a workflow.', agent: { tools: [...TOOLS], mcpServerIds: [], webSearch: false, skillIds: [], maxToolCalls: 5 }, branches: [{ id: 'success', next: null }, { id: 'failure', next: null }] };
    const workflow = ok<{ id: string }>(await rest(ADMIN).call('workflows.create', { name: `Builder ${tag()}`, type: 'informational:account', from: { format: 1, triggers: [], steps: [step], settings: {} } }), 'a workflow with an agent step');
    ok(await rest(ADMIN).call('workflows.publish', { id: workflow.id }), 'publishing it');
    const ada = await person(h, 'Ada');
    mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ text: 'Nothing to build.' }]);
    ok(await rest(ADMIN).call('workflows.enrol', { workflowId: workflow.id, recordIds: [ada.id] }), 'enrolling Ada');
    await until(async () => {
      await h.engine?.settle();
      return given(mark, 'workflows.create') === undefined ? null : true;
    }, "the agent task's model being asked", 30_000);
    for (const name of TOOLS) expect(examplesIn(given(mark, name) ?? ''), `an agent task's model: ${name}`).toEqual([example]);
  }, 3 * 60_000);

  it("regression: the in-app assistant's model is given the description with its example whole, not cut in the middle of it", async () => {
    const example = examplesIn(described('workflows.create'))[0];
    const mark = h.fakes.ai.calls.length;
    h.fakes.ai.script([{ tools: TOOLS.map((tool) => ({ tool, input: {} })) }, { text: 'Nothing built.' }]);
    ok(await rest(ADMIN).call('assistant.messages.send', { text: 'Build me a workflow that follows up new enquiries.' }), 'asking the assistant');
    for (const name of TOOLS) {
      const description = given(mark, name) ?? '';
      expect([description.length, examplesIn(description)], `the in-app assistant's model: ${name}: ${description.slice(-160)}`).toEqual([`${h.registry.get(name)?.title ?? ''}. ${described(name)}`.length, [example]]);
    }
  }, 3 * 60_000);
});
