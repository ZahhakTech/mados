// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CARD, payAccount, usd } from './attack-payments.ts';
import { carrierAccountOf, eventBody, signed } from './attack-phone.ts';
import { ADMIN, OWNER, acmeMain, bootInjection, connect, must, ok, person, rest, tag, until, type Driver, type Harness, type Outcome } from './attack-prompt-injection.ts';
import { NO_WORKFLOWS, asRole } from './attack-workflows.ts';

const SAM = 'Sam';
const KIM = 'Kim';
const TOOLS_LIST = 'workflows.tools.list';
const STEPS_LIST = 'workflows.steps.list';
const NAMES_MOST = 20;
const SHARED_FIELDS = ['disabled', 'id', 'name', 'next'];
const WHOLE_LIST_MS = 2_000;
const DAY = 24 * 60 * 60_000;

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

interface Listed {
  name: string;
  description: string;
  input?: unknown;
}
type Schema = Record<string, unknown>;
interface Kind {
  kind: string;
  description: string;
  fields?: Schema;
  example?: Record<string, unknown>;
}
interface Steps {
  shared: { description: string; fields?: Schema };
  steps: Kind[];
}

const sam = (): Driver => rest(h, SAM);
const toolsOf = async (d: Driver, input: Record<string, unknown>, what: string): Promise<Listed[]> => ok<{ tools: Listed[] }>(await d.call(TOOLS_LIST, input), what).tools;
const stepsOf = async (input: Record<string, unknown>, what: string, d: Driver = sam()): Promise<Steps> => ok<Steps>(await d.call(STEPS_LIST, input), what);
const refusal = (outcome: Outcome): [string, string[]] => (outcome.ok ? ['ok', []] : [outcome.error.code, (outcome.error.fields ?? []).map((f) => f.path)]);

const machinery = () =>
  h.registry.tools.filter((t) => t.principals.includes('workflow') && t.ingress === undefined && !/(^|\.)erase$|\.erasures?\b/.test(t.name) && !(t.sensitive !== false && t.sensitive.kind === 'permanent'));
const mayRun = () => machinery().filter((t) => t.principals.includes('user'));

async function surfaces(): Promise<[string, Driver][]> {
  const mcp = (await connect(h, SAM, { access: 'full' })).driver;
  return [
    ['rest', sam()],
    ['cli', h.as(SAM, { subAccount: 'Acme' }).driver('cli')],
    ['mcp', mcp],
  ];
}

const KEYWORDS = ['$defs', '$ref', 'additionalProperties', 'allOf', 'anyOf', 'const', 'default', 'description', 'enum', 'exclusiveMinimum', 'format', 'items', 'maximum', 'maxItems', 'minItems', 'minLength', 'minimum', 'pattern', 'properties', 'propertyNames', 'required', 'type'];
const FORMATS = ['uuid', 'date-time', 'uri'];
const AN_ID = '018f3a1c-7b2e-7c4d-9a1b-3c5d7e9f1a2b';
const AN_ADDRESS = 'https://example.com/hook';
const TEXTS = ['x', 'k1', '09:00', 'USD', AN_ID, '2026-12-01T10:00:00Z'];

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const defOf = (root: Schema, ref: string): Schema => ((root['$defs'] as Record<string, Schema> | undefined) ?? {})[ref.split('/').at(-1) ?? ''] ?? {};

function keywordsOf(schema: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(schema)) for (const s of schema) keywordsOf(s, into);
  else if (isObject(schema)) {
    for (const [key, value] of Object.entries(schema)) {
      into.add(key);
      if (key === 'properties' || key === '$defs') for (const s of Object.values(value as object)) keywordsOf(s, into);
      else if (!['enum', 'const', 'required', 'default'].includes(key)) keywordsOf(value, into);
    }
  }
  return into;
}

function sampleFields(schema: Schema): string[] {
  const names = [...((schema['required'] as string[] | undefined) ?? [])];
  for (const group of (schema['allOf'] as Schema[] | undefined) ?? []) names.push(...sampleFields(group));
  const first = (schema['anyOf'] as Schema[] | undefined)?.[0];
  if (first) names.push(...sampleFields(first));
  return names;
}

function sample(schema: Schema, root: Schema): unknown {
  if (typeof schema['$ref'] === 'string') return sample(defOf(root, schema['$ref']), root);
  if ('const' in schema) return schema['const'];
  if (Array.isArray(schema['enum'])) return schema['enum'][0];
  const options = schema['anyOf'];
  if (Array.isArray(options)) return sample((options as Schema[]).find((o) => o['type'] !== 'null') ?? {}, root);
  const type = schema['type'];
  if (type === 'string') {
    if (schema['format'] === 'uri') return AN_ADDRESS;
    const pattern = typeof schema['pattern'] === 'string' ? new RegExp(schema['pattern']) : null;
    return TEXTS.find((text) => (pattern === null || pattern.test(text)) && text.length >= (typeof schema['minLength'] === 'number' ? schema['minLength'] : 0)) ?? 'x';
  }
  if (type === 'number' || type === 'integer') {
    if (typeof schema['exclusiveMinimum'] === 'number') return schema['exclusiveMinimum'] + 1;
    return typeof schema['minimum'] === 'number' ? Math.max(schema['minimum'], 1) : 1;
  }
  if (type === 'boolean') return false;
  if (type === 'array') return Array.from({ length: typeof schema['minItems'] === 'number' ? schema['minItems'] : 0 }, () => sample((schema['items'] as Schema | undefined) ?? {}, root));
  if (type === 'object') {
    const properties = (schema['properties'] as Record<string, Schema> | undefined) ?? {};
    return Object.fromEntries(sampleFields(schema).map((name) => [name, sample(properties[name] ?? {}, root)]));
  }
  return 'x';
}

function isType(type: string, value: unknown): boolean {
  if (type === 'object') return isObject(value);
  if (type === 'array') return Array.isArray(value);
  if (type === 'null') return value === null;
  if (type === 'integer') return Number.isInteger(value);
  return typeof value === type;
}

function misfits(schema: Schema, value: unknown, root: Schema, at = ''): string[] {
  if (typeof schema['$ref'] === 'string') return misfits(defOf(root, schema['$ref']), value, root, at);
  const out: string[] = [];
  if ('const' in schema && !isDeepStrictEqual(schema['const'], value)) out.push(`${at}: is not ${JSON.stringify(schema['const'])}`);
  if (Array.isArray(schema['enum']) && !schema['enum'].some((e) => isDeepStrictEqual(e, value))) out.push(`${at}: is not one of ${JSON.stringify(schema['enum'])}`);
  for (const condition of (schema['allOf'] as Schema[] | undefined) ?? []) out.push(...misfits(condition, value, root, at));
  const options = schema['anyOf'];
  if (Array.isArray(options) && !(options as Schema[]).some((o) => misfits(o, value, root, at).length === 0)) out.push(`${at}: fits none of its ${options.length} shapes`);
  const type = schema['type'];
  if (typeof type === 'string' && !isType(type, value)) return [...out, `${at}: is not ${type === 'object' || type === 'array' || type === 'integer' ? 'an' : 'a'} ${type}`];
  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) out.push(`${at}: is shorter than ${schema['minLength']}`);
    if (typeof schema['pattern'] === 'string' && !new RegExp(schema['pattern']).test(value)) out.push(`${at}: does not fit its pattern`);
    if (schema['format'] === 'uri' && !URL.canParse(value)) out.push(`${at}: is not an address`);
  } else if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) out.push(`${at}: is under ${schema['minimum']}`);
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) out.push(`${at}: is over ${schema['maximum']}`);
    if (typeof schema['exclusiveMinimum'] === 'number' && value <= schema['exclusiveMinimum']) out.push(`${at}: is not over ${schema['exclusiveMinimum']}`);
  } else if (Array.isArray(value)) {
    if (typeof schema['maxItems'] === 'number' && value.length > schema['maxItems']) out.push(`${at}: has more than ${schema['maxItems']} items`);
    if (typeof schema['minItems'] === 'number' && value.length < schema['minItems']) out.push(`${at}: has fewer than ${schema['minItems']} items`);
    if (isObject(schema['items'])) for (const [i, item] of value.entries()) out.push(...misfits(schema['items'], item, root, `${at}.${i}`));
  } else if (isObject(value)) {
    const properties = (schema['properties'] as Record<string, Schema> | undefined) ?? {};
    for (const name of (schema['required'] as string[] | undefined) ?? []) if (!(name in value)) out.push(`${at}.${name}: is missing`);
    const more = schema['additionalProperties'];
    for (const [name, held] of Object.entries(value)) {
      const own = properties[name];
      if (own) out.push(...misfits(own, held, root, `${at}.${name}`));
      else if (more === false) out.push(`${at}.${name}: is not a field here`);
      else if (isObject(more)) out.push(...misfits(more, held, root, `${at}.${name}`));
    }
  }
  return out;
}

const stepMisfits = (listed: Steps, kind: Kind, step: Record<string, unknown>): string[] => [...misfits(kind.fields ?? {}, step, kind.fields ?? {}), ...misfits(listed.shared.fields ?? {}, step, listed.shared.fields ?? {})];

let made = 0;
const fresh = (prefix: string): string => `${prefix}${tag()}${++made}`;

const drafting = (steps: readonly Record<string, unknown>[], d: Driver = rest(h, ADMIN)): Promise<Outcome> =>
  d.call('workflows.create', { name: fresh('Listed '), type: 'marketing', from: { format: 1, triggers: [], steps, settings: {} } });

const problemsOf = async (id: string): Promise<unknown[]> => ok<{ problems: unknown[] }>(await rest(h, ADMIN).call('workflows.validate', { id }), 'validating the draft').problems;

interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string } | null;
  log: { stepId: string | null; outcome: string; branch: string | null; reason: string | null }[];
}

async function enrolIn(steps: readonly Record<string, unknown>[], recordId: string): Promise<string> {
  const admin = rest(h, ADMIN);
  const workflow = ok<{ id: string }>(await drafting(steps), 'making the workflow');
  ok(await admin.call('workflows.publish', { id: workflow.id }), 'publishing it');
  const enrolled = ok<{ enrollments: { id: string }[] }>(await admin.call('workflows.enrol', { workflowId: workflow.id, recordIds: [recordId] }), 'enrolling the Contact');
  const id = enrolled.enrollments[0]?.id;
  must(id !== undefined, `enrolling made no Enrollment: ${JSON.stringify(enrolled)}`);
  return id;
}

function enrollmentWhen(id: string, rests: (e: Enrollment) => boolean, what: string): Promise<Enrollment> {
  return until(async () => {
    await h.engine?.settle();
    const e = ok<Enrollment>(await rest(h, ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    return rests(e) ? e : null;
  }, what, 40_000);
}

const tagsOf = async (id: string): Promise<string[]> => ok<{ tags: { name: string }[] }>(await rest(h, OWNER).call('contacts.get', { id }), 'reading the Contact').tags.map((t) => t.name);

function branchesNamed(kind: Kind): string[] {
  const names = /branches by id(?:, else in order)?: ([a-z, -]+)\./.exec(kind.description)?.[1] ?? '';
  return names.split(',').map((name) => name.trim()).filter(Boolean);
}

const onlyById = (kind: Kind): boolean => /branches by id: /.test(kind.description);

function branching(step: Record<string, unknown>, ids: readonly string[], mark: string): Record<string, unknown>[] {
  const tags = ids.map((id) => ({ id: fresh('t'), kind: 'tags', action: 'add', tags: [`${mark}-${id}`], next: null }));
  return [{ ...step, branches: ids.map((id, i) => ({ id, next: tags[i]?.id ?? null })) }, ...tags];
}

async function taken(enrollmentId: string, stepId: string, contactId: string, mark: string): Promise<{ branch: string | null; tags: string[] }> {
  const e = await enrollmentWhen(enrollmentId, (now) => now.status !== 'active', 'the Enrollment to end');
  const entry = e.log.filter((l) => l.stepId === stepId).at(-1);
  return { branch: entry?.branch ?? null, tags: (await tagsOf(contactId)).filter((name) => name.startsWith(`${mark}-`)) };
}

describe('workflows.tools.list', () => {
  it('with no names answers every tool a workflow may call by its name and its title, none with an input; named, a tool comes with its description and its input', async () => {
    const whole = await toolsOf(sam(), {}, 'listing every tool');
    const registry = mayRun();
    expect(whole.filter((t) => t.input !== undefined).map((t) => t.name), 'no tool of the whole list carries an input').toEqual([]);
    expect(whole.map((t) => t.name), "the registry's tools a workflow may call, by name").toEqual(registry.map((t) => t.name).sort((a, b) => a.localeCompare(b)));
    expect(whole.filter((t) => t.description !== h.registry.get(t.name)?.title).map((t) => t.name), 'each with its title as its line').toEqual([]);
    expect([whole.length > 500, whole.some((t) => t.name === 'records.tags.add'), whole.some((t) => t.name === 'contacts.erase')]).toEqual([true, true, false]);
    const own = machinery().filter((t) => !t.principals.includes('user')).map((t) => t.name);
    expect(own).toHaveLength(8);
    expect(own).toEqual(expect.arrayContaining(['workflows.code.run', 'affiliate-programs.hold', 'workflows.steps.copy-contact']));
    expect(own.filter((name) => whole.some((tool) => tool.name === name)), 'tools reserved for workflow machinery stay out of the picker').toEqual([]);
    const admin = rest(h, 'Acme Admin');
    const program = ok<{ id: string }>(await admin.call('affiliate-programs.create', { name: 'Partner program picker check', commission: { type: 'percent', percent: 10, per: 'sale' } }), 'creating a real program');
    const held = await admin.call('affiliate-programs.hold', { id: program.id });
    expect(held.ok, 'a User cannot invoke the workflow program lock directly').toBe(false);
    expect((await toolsOf(sam(), { names: own }, 'asking for them by name')).map((t) => t.name), 'nor answered by name').toEqual([]);

    const names = whole.slice(0, NAMES_MOST - 1).map((t) => t.name).concat('records.tags.add');
    const named = await toolsOf(sam(), { names }, 'asking for 20 tools by name');
    expect(named.map((t) => t.name)).toEqual([...new Set(names)].sort((a, b) => a.localeCompare(b)));
    expect(named.filter((t) => t.description !== h.registry.get(t.name)?.description).map((t) => t.name), 'each named tool with its full description').toEqual([]);
    expect(named.filter((t) => !isObject(t.input) || t.input['type'] !== 'object').map((t) => t.name), 'and its input as a JSON Schema').toEqual([]);
    const tagging = named.find((t) => t.name === 'records.tags.add')?.input as { properties?: Record<string, unknown>; required?: string[] } | undefined;
    expect([Object.keys(tagging?.properties ?? {}).includes('recordId'), tagging?.required?.includes('tags')]).toEqual([true, true]);
  }, 3 * 60_000);

  it('a named tool closed to workflows, one a workflow may not call and a name no tool has are left out; 21 names are refused; no name answers none: on REST, the CLI and MCP', async () => {
    const whole = (await toolsOf(sam(), {}, 'listing every tool')).map((t) => t.name);
    const closed = ['contacts.erase', 'assistant.messages.send', 'nope.nothing'];
    must(h.registry.get('contacts.erase') !== undefined && h.registry.get('assistant.messages.send') !== undefined, 'the tools left out are registered');
    for (const [surface, d] of await surfaces()) {
      expect((await toolsOf(d, { names: ['records.tags.add', ...closed] }, `${surface}: asking for one open tool and three that are not`)).map((t) => t.name), surface).toEqual(['records.tags.add']);
      expect(refusal(await d.call(TOOLS_LIST, { names: whole.slice(0, NAMES_MOST + 1) })), `${surface}: 21 names`).toEqual(['invalid_input', ['names']]);
      expect((await toolsOf(d, { names: whole.slice(0, NAMES_MOST) }, `${surface}: 20 names`)).length, `${surface}: 20 names`).toBe(NAMES_MOST);
      expect(await toolsOf(d, { names: [] }, `${surface}: no name`), `${surface}: an empty list of names`).toEqual([]);
    }
  }, 3 * 60_000);

  it('q narrows the whole list and the named tools alike, by the name, the title or the description', async () => {
    const named = await toolsOf(sam(), { q: 'tag', names: ['records.tags.add', 'records.tags.remove', 'tasks.create'] }, 'q with names');
    expect(named.map((t) => [t.name, t.input !== undefined])).toEqual([
      ['records.tags.add', true],
      ['records.tags.remove', true],
    ]);
    const registry = mayRun();
    const holding = (q: string) => registry.filter((t) => [t.name, t.title, t.description].some((text) => text.toLowerCase().includes(q))).map((t) => t.name).sort((a, b) => a.localeCompare(b));
    expect((await toolsOf(sam(), { q: 'TAG' }, 'q alone')).map((t) => t.name), 'q alone, whatever its case').toEqual(holding('tag'));
    let only: { name: string; word: string } | null = null;
    for (const t of registry) {
      const word = t.title.toLowerCase().split(/[^a-z]+/).find((w) => w.length >= 6 && !t.name.toLowerCase().includes(w) && !t.description.toLowerCase().includes(w));
      if (word !== undefined) {
        only = { name: t.name, word };
        break;
      }
    }
    must(only !== null, 'a tool with a word only its title holds');
    expect((await toolsOf(sam(), { q: only.word }, 'q by a word of a title')).map((t) => t.name), `"${only.word}" is only in the title of ${only.name}`).toContain(only.name);
  }, 3 * 60_000);

  it('and workflows.steps.list are refused to a User with no view in Workflows', async () => {
    await asRole(h, SAM, NO_WORKFLOWS, async () => {
      for (const [tool, input] of [[TOOLS_LIST, {}], [TOOLS_LIST, { names: ['records.tags.add'] }], [STEPS_LIST, {}], [STEPS_LIST, { kinds: ['wait'] }]] as const) {
        expect(refusal(await sam().call(tool, input))[0], `${tool} ${JSON.stringify(input)}`).toBe('forbidden');
      }
    });
    expect((await toolsOf(sam(), { names: ['records.tags.add'] }, 'Sam with the User Role again')).length).toBe(1);
  }, 3 * 60_000);

  it('answers the same list in every Sub-account and at Account scope, a module switched off there or not', async () => {
    const acme = await toolsOf(sam(), {}, 'Acme');
    const birchAdmin = rest(h, 'Birch Admin', 'Birch');
    expect(await toolsOf(birchAdmin, {}, 'Birch'), 'Birch reads what Acme reads').toEqual(acme);
    expect(await toolsOf(rest(h, OWNER, null), {}, 'Account scope'), 'and so does the Owner at Account scope').toEqual(acme);
    const account = rest(h, OWNER, null);
    const birch = h.world.subAccount('Birch').id;
    ok(await account.call('clients.features.set', { target: { subAccountId: birch }, features: { payments: false } }), 'switching Payments off in Birch');
    try {
      expect(refusal(await birchAdmin.call('payments.products.list', {}))[0], 'Payments is off in Birch').toBe('forbidden');
      expect(await toolsOf(birchAdmin, {}, 'Birch with Payments off'), 'the list is the same with a module switched off').toEqual(acme);
    } finally {
      ok(await account.call('clients.features.set', { target: { subAccountId: birch }, features: { payments: true } }), 'switching Payments back on');
    }
  }, 3 * 60_000);

  it(`the whole list answers in well under ${WHOLE_LIST_MS} ms (the fastest of three calls)`, async () => {
    const took: number[] = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const whole = await toolsOf(sam(), {}, 'listing every tool');
      took.push(performance.now() - start);
      must(whole.length > 500, 'the whole list');
    }
    expect(Math.min(...took), `the three calls took ${took.map((ms) => Math.round(ms)).join(', ')} ms`).toBeLessThan(WHOLE_LIST_MS);
  }, 3 * 60_000);
});

describe('workflows.steps.list', () => {
  it('with no kinds lists every step kind once by its name and one line, with no fields: the kinds its own input names and workflows.create names; a kind that does not exist is refused naming them', async () => {
    const listed = await stepsOf({}, 'listing the step kinds');
    const kinds = listed.steps.map((s) => s.kind);
    const tool = h.registry.get(STEPS_LIST);
    must(tool !== undefined, `${STEPS_LIST} is registered`);
    const own = (await toolsOf(sam(), { names: ['workflows.steps.list'] }, 'the input of workflows.steps.list'))[0]?.input as { properties?: { kinds?: { items?: { enum?: string[] }; anyOf?: { items?: { enum?: string[] } }[] } } } | undefined;
    const taken = own?.properties?.kinds?.items?.enum ?? own?.properties?.kinds?.anyOf?.flatMap((o) => o.items?.enum ?? []) ?? [];
    const refused = await drafting([{ id: 's1', kind: 'no-such-kind', next: null }]);
    const named = /The kinds are: ([^.]+)\./.exec(refused.ok ? '' : refused.error.message)?.[1]?.split(', ') ?? [];
    expect([kinds.length, new Set(kinds).size, kinds.length >= 38], `the kinds: ${kinds.join(', ')}`).toEqual([kinds.length, kinds.length, true]);
    expect(kinds, "the kinds the read's own input takes").toEqual(taken);
    expect(kinds, 'the kinds workflows.create names').toEqual(named);
    expect(listed.steps.filter((s) => s.description.trim() === '' || s.fields !== undefined || s.example !== undefined).map((s) => s.kind), 'each with one line, and no fields or example').toEqual([]);
    expect([listed.shared.description.includes('"next"'), listed.shared.fields], 'what every step has is said once, in words').toEqual([true, undefined]);

    for (const [surface, d] of await surfaces()) {
      const bad = await d.call(STEPS_LIST, { kinds: ['wait', 'no-such-kind'] });
      expect(refusal(bad), `${surface}: a kind that does not exist`).toEqual(['invalid_input', ['kinds.1']]);
      expect(kinds.filter((kind) => !JSON.stringify(bad).includes(`"${kind}\\"`) && !JSON.stringify(bad).includes(kind)), `${surface}: the refusal names the kinds`).toEqual([]);
      const none = await stepsOf({ kinds: [] }, `${surface}: no kind`, d);
      expect([none.steps, isObject(none.shared.fields)], `${surface}: an empty list of kinds answers no step`).toEqual([[], true]);
      expect((await stepsOf({ kinds: ['wait', 'tags'] }, `${surface}: two kinds`, d)).steps.map((s) => [s.kind, isObject(s.fields)]), `${surface}: the kinds asked for, in the list's order, with their fields`).toEqual([
        ['tags', true],
        ['wait', true],
      ]);
    }
  }, 3 * 60_000);

  it("no kind's own fields repeat a field every step has; shared says those once (id, name, disabled, next), and each kind's fields say its kind", async () => {
    const kinds = (await stepsOf({}, 'listing the step kinds')).steps.map((s) => s.kind);
    const listed = await stepsOf({ kinds }, 'every kind with its fields');
    const shared = listed.shared.fields ?? {};
    expect([Object.keys((shared['properties'] as object | undefined) ?? {}).sort(), shared['required']]).toEqual([SHARED_FIELDS, ['id']]);
    const used = new Set<string>(keywordsOf(shared));
    const repeated: Record<string, string[]> = {};
    for (const kind of listed.steps) {
      const fields = kind.fields ?? {};
      keywordsOf(fields, used);
      const properties = (fields['properties'] as Record<string, Schema> | undefined) ?? {};
      const again = Object.keys(properties).filter((name) => SHARED_FIELDS.includes(name));
      if (again.length > 0) repeated[kind.kind] = again;
      expect([fields['type'], properties['kind']?.['const'], (fields['required'] as string[] | undefined)?.includes('kind')], `${kind.kind}: an object that says its kind`).toEqual(['object', kind.kind, true]);
    }
    expect(repeated, 'the kinds whose own fields repeat a shared field').toEqual({});
    expect([...used].filter((keyword) => !KEYWORDS.includes(keyword)), "a JSON Schema keyword this file's checker does not know").toEqual([]);
    const formats = new Set([...JSON.stringify(listed).matchAll(/"format":"([^"]+)"/g)].map((m) => m[1] ?? ''));
    expect([...formats].filter((format) => !FORMATS.includes(format)), 'a format it does not know').toEqual([]);
  }, 3 * 60_000);

  it("for every kind, a step built from its listed fields is one workflows.create accepts, and a step with a required field's name mistyped is refused by the listed fields and by workflows.create alike", async () => {
    const kinds = (await stepsOf({}, 'listing the step kinds')).steps.map((s) => s.kind);
    const listed = await stepsOf({ kinds }, 'every kind with its fields');
    const main = await acmeMain(h);
    const aTool = (await toolsOf(sam(), { q: 'records.tags.add' }, 'a tool a step may call'))[0]?.name ?? '';
    const beyond: Record<string, (step: Record<string, unknown>) => Record<string, unknown>> = {
      call: (step) => ({ ...step, channelAccountId: main.id }),
      'voicemail-drop': (step) => ({ ...step, channelAccountId: main.id }),
      tool: (step) => ({ ...step, tool: aTool }),
      split: (step) => ({ ...step, branches: [{ id: 'a', percent: 100 }] }),
      'ab-test': (step) => ({ ...step, branches: [{ id: 'a', percent: 100 }] }),
    };
    const needed: string[] = [];
    const noRequired: string[] = [];
    const wrong: Record<string, unknown> = {};
    for (const kind of listed.steps) {
      const fields = kind.fields ?? {};
      let step: Record<string, unknown> = { id: 's1', next: null, ...(sample(fields, fields) as Record<string, unknown>) };
      let accepted = await drafting([step]);
      const more = beyond[kind.kind];
      if (!accepted.ok && more) {
        needed.push(kind.kind);
        step = more(step);
        accepted = await drafting([step]);
      }
      const fit = stepMisfits(listed, kind, step);
      if (!accepted.ok || fit.length > 0) wrong[kind.kind] = { step, create: accepted.ok ? 'ok' : accepted.error, listed: fit };
      const required = ((fields['required'] as string[] | undefined) ?? []).filter((name) => name !== 'kind');
      if (!required.length && !misfits(fields, { kind: kind.kind }, fields).length) noRequired.push(kind.kind);
      for (const name of required) {
        const { [name]: value, ...others } = step;
        const mistyped = { ...others, [`${name}s`]: value };
        const byList = stepMisfits(listed, kind, mistyped).filter((why) => why.startsWith(`.${name}:`));
        const byCreate = refusal(await drafting([mistyped]));
        if (byList.length !== 1 || byCreate[0] !== 'invalid_input' || !byCreate[1].includes(`from.steps.0.${name}`)) wrong[`${kind.kind}.${name}`] = { mistyped, create: byCreate, listed: byList };
      }
    }
    expect(wrong, 'the kinds whose listed fields and workflows.create disagree').toEqual({});
    expect(needed, 'the kinds a step cannot be built for from the list alone').toEqual(['call', 'voicemail-drop', 'tool', 'split', 'ab-test']);
    expect(noRequired).toEqual(['comment-reply', 'delete', 'wait']);
  }, 5 * 60_000);

  it('the review request catalogue and the draft agree on the legacy channel, the one-to-three channel list and a missing selection', async () => {
    const listed = await stepsOf({ kinds: ['review-request'] }, 'reading review request fields');
    const kind = listed.steps.find((item) => item.kind === 'review-request');
    if (!kind) throw new Error('review request step missing from catalogue');
    for (const [fields, accepted] of [
      [{ channel: 'email' }, true], [{ channels: ['whatsapp', 'sms', 'email'] }, true],
      [{}, false], [{ channels: [] }, false], [{ channels: ['sms', 'email', 'whatsapp', 'sms'] }, false],
    ] as const) {
      const step = { kind: kind.kind, id: 's1', next: null, ...fields };
      expect(stepMisfits(listed, kind, step).length === 0, JSON.stringify(fields)).toBe(accepted);
      expect((await drafting([step])).ok, JSON.stringify(fields)).toBe(accepted);
    }
  });

  it("a call step's, an AI call step's, a find-or-create step's and a find-Opportunity step's listed fields name the branch ids their line names, as the only values of a branch's id; no other kind's branch id is held to a list", async () => {
    const kinds = (await stepsOf({}, 'listing the step kinds')).steps.map((s) => s.kind);
    const listed = await stepsOf({ kinds }, 'every kind with its fields');
    const plain = (schema: Schema | undefined, root: Schema): Schema => {
      if (schema === undefined) return {};
      if (typeof schema['$ref'] === 'string') return plain(defOf(root, schema['$ref']), root);
      const options = schema['anyOf'];
      if (Array.isArray(options)) return plain((options as Schema[]).find((o) => o['type'] !== 'null'), root);
      return schema;
    };
    const idsListed: Record<string, unknown> = {};
    const branching: string[] = [];
    for (const kind of listed.steps) {
      const fields = kind.fields ?? {};
      const branches = plain(((fields['properties'] as Record<string, Schema> | undefined) ?? {})['branches'], fields);
      if (branches['type'] !== 'array') continue;
      branching.push(kind.kind);
      const id = plain(((plain(branches['items'] as Schema | undefined, fields)['properties'] as Record<string, Schema> | undefined) ?? {})['id'], fields);
      if (Array.isArray(id['enum'])) idsListed[kind.kind] = id['enum'];
      must(id['type'] === 'string', `a branch's id of ${kind.kind} is text`);
    }
    must(branching.length > 4 && branching.includes('charge'), `several kinds branch (${branching.join(', ')})`);
    const lineOf = (name: string) => branchesNamed(listed.steps.find((s) => s.kind === name) ?? { kind: name, description: '' });
    expect(idsListed).toEqual({ call: lineOf('call'), 'ai-call': lineOf('ai-call'), 'find-create': lineOf('find-create'), 'find-opportunity': lineOf('find-opportunity') });
    expect([lineOf('call'), lineOf('ai-call'), lineOf('find-create')]).toEqual([
      ['answered', 'voicemail', 'busy', 'user-no-answer', 'no-answer'],
      ['answered', 'voicemail', 'no-answer', 'busy', 'failed', 'outside-hours'],
      ['found', 'created', 'several'],
    ]);
    expect(lineOf('find-opportunity')).toEqual(['found', 'none']);
  }, 2 * 60_000);

  it('a call step, an AI call step and a find-or-create step are refused a branch under an id they never take, when created and when the draft is changed, naming the ids they take; every id their line names is accepted', async () => {
    const listed = await stepsOf({ kinds: ['call', 'ai-call', 'find-create'] }, 'the three kinds with their fields');
    const BORROWED: Record<string, string> = { call: 'found', 'ai-call': 'user-no-answer', 'find-create': 'answered' };
    const main = await acmeMain(h);
    const admin = rest(h, ADMIN);
    const definition = (steps: readonly Record<string, unknown>[]) => ({ format: 1, triggers: [], steps, settings: {} });
    const seen: Record<string, unknown> = {};
    for (const kind of listed.steps) {
      const fields = kind.fields ?? {};
      const ids = branchesNamed(kind);
      must(onlyById(kind) && ids.length >= 3, `the line of ${kind.kind} names the ids it goes on by`);
      const base = { id: 's1', next: null, ...(sample(fields, fields) as Record<string, unknown>), ...(kind.kind === 'call' ? { channelAccountId: main.id } : {}) };
      const withBranches = (...names: string[]) => [{ ...base, branches: names.map((id) => ({ id, next: null })) }];
      const refusedFor = (outcome: Outcome, at: string, unknown: readonly string[]) =>
        outcome.ok
          ? 'ok'
          : [outcome.error.code, (outcome.error.fields ?? []).map((f) => f.path), ids.every((id) => outcome.error.message.includes(id)), unknown.every((id) => outcome.error.message.includes(`"${id}"`)), at];

      const every = await drafting(withBranches(...ids));
      const made = ok<{ id: string }>(every, `a ${kind.kind} step with every id its line names`);
      const draftOf = async () => JSON.stringify(ok<{ draft: unknown }>(await admin.call('workflows.get', { id: made.id }), 'reading the draft').draft);
      const before = await draftOf();
      const changed = await admin.call('workflows.update', { id: made.id, definition: definition(withBranches(ids[0] ?? '', 'picked-up')) });
      seen[kind.kind] = {
        other: refusedFor(await drafting(withBranches('x')), 'create', ['x']),
        mixed: refusedFor(await drafting(withBranches(ids[0] ?? '', 'x', 'y')), 'create', ['x', 'y']),
        borrowed: refusedFor(await drafting(withBranches(BORROWED[kind.kind] ?? '')), 'create', [BORROWED[kind.kind] ?? '']),
        changed: refusedFor(changed, 'update', ['picked-up']),
        draftKept: (await draftOf()) === before,
      };
    }
    const refused = (at: string, where: string) => ['invalid_input', [where], true, true, at];
    const each = { other: refused('create', 'from.steps.0.branches'), mixed: refused('create', 'from.steps.0.branches'), borrowed: refused('create', 'from.steps.0.branches'), changed: refused('update', 'definition.steps.0.branches'), draftKept: true };
    expect(seen).toEqual({ call: each, 'ai-call': each, 'find-create': each });
  }, 3 * 60_000);

  it('a draft that already holds a branch a call step never takes names it as a problem when validated, and is not published', async () => {
    const main = await acmeMain(h);
    const admin = rest(h, ADMIN);
    const made = ok<{ id: string }>(await drafting([{ id: 's1', kind: 'call', channelAccountId: main.id, ringFirst: 'owner', next: null, branches: [{ id: 'answered', next: null }] }]), 'a call step with an answered branch');
    must((await problemsOf(made.id)).every((p) => !JSON.stringify(p).includes('never taken')), 'the draft has no such problem as made');
    const { rowCount } = await h.pools.migrator.query(`UPDATE workflows SET draft = replace(draft::text, '"answered"', '"picked-up"')::jsonb WHERE id = $1 AND draft::text LIKE '%"answered"%'`, [made.id]);
    must(rowCount === 1, "the draft's row was changed");
    const problems = (await problemsOf(made.id)).map((p) => JSON.stringify(p)).filter((p) => p.includes('never taken'));
    const published = await admin.call('workflows.publish', { id: made.id });
    const status = ok<{ status: string }>(await admin.call('workflows.get', { id: made.id }), 'reading the workflow').status;
    expect({ problems: problems.length, names: problems.every((p) => p.includes('picked-up') && p.includes('answered') && p.includes('no-answer')), at: problems.every((p) => p.includes('steps.s1.branches')), published: published.ok, status }).toEqual({ problems: 1, names: true, at: true, published: false, status: 'draft' });
  }, 2 * 60_000);

  it('the examples it carries (a wait, a tag step) fit their kinds, and build as they are a definition that creates and validates with no problem', async () => {
    const kinds = (await stepsOf({}, 'listing the step kinds')).steps.map((s) => s.kind);
    const listed = await stepsOf({ kinds }, 'every kind with its fields');
    const withExample = listed.steps.filter((s) => s.example !== undefined);
    expect(['wait', 'tags'].filter((kind) => !withExample.some((s) => s.kind === kind)), 'a wait and a tag step have an example').toEqual([]);
    expect(withExample.map((s) => [s.kind, s.example?.['kind'], stepMisfits(listed, s, s.example ?? {})]), 'each example is of its kind and fits its fields').toEqual(withExample.map((s) => [s.kind, s.kind, []]));
    const examples = withExample.map((s) => s.example ?? {});
    const together = ok<{ id: string; draft: { steps: { id: string; kind: string }[] } }>(await drafting(examples), 'a definition of the examples as they are');
    expect([together.draft.steps.map((s) => s.kind), await problemsOf(together.id)]).toEqual([withExample.map((s) => s.kind), []]);
    for (const example of examples) {
      const alone = ok<{ id: string }>(await drafting([{ ...example, next: null }]), `a definition of the ${String(example['kind'])} example alone`);
      expect(await problemsOf(alone.id), `the ${String(example['kind'])} example alone`).toEqual([]);
    }
  }, 3 * 60_000);
});

describe('the branches workflows.steps.list names', () => {
  const kindOf = async (kind: string): Promise<Kind> => {
    const found = (await stepsOf({}, 'listing the step kinds')).steps.find((s) => s.kind === kind);
    must(found !== undefined, `the list has the kind ${kind}`);
    return found;
  };

  async function withCard(): Promise<string> {
    await payAccount(h);
    const payer = await person(h, 'Payer');
    ok(await rest(h, OWNER).call('payments.cards.save', { contactId: payer.id, card: CARD, agreement: 'I agree that Acme may charge this card for the amounts I agree to.' }), 'saving a card');
    return payer.id;
  }

  it('for a charge are the ones an Enrollment takes: paid, failed and unknown by id whatever their order, else in order', async () => {
    const names = branchesNamed(await kindOf('charge'));
    expect(names, "the charge kind's line").toEqual(['paid', 'failed', 'unknown']);
    const charge = () => ({ id: fresh('c'), kind: 'charge', amount: usd(50), description: 'Workflow charge' });
    const run = async (ids: readonly string[], provider: () => void, days = 0): Promise<{ branch: string | null; tags: string[]; mark: string }> => {
      const payer = await withCard();
      const mark = fresh('took');
      const steps = branching(charge(), ids, mark);
      provider();
      const enrollment = await enrolIn(steps, payer);
      const stepId = String(steps[0]?.['id']);
      if (days > 0) {
        await enrollmentWhen(enrollment, (e) => e.status !== 'active' || e.waitingOn?.kind === 'provider', 'the charge to wait for the provider');
        await h.clock.advance(days * DAY + 60_000);
      }
      return { ...(await taken(enrollment, stepId, payer, mark)), mark };
    };
    const byId = [...names].reverse();
    const paid = await run(byId, () => undefined);
    expect([paid.branch, paid.tags], 'a charge the provider took').toEqual(['paid', [`${paid.mark}-paid`]]);
    const failed = await run(byId, () => h.fakes.payments.failNext({ code: 'card_declined', message: 'Your card was declined.' }));
    expect([failed.branch, failed.tags], 'a charge the provider declined').toEqual(['failed', [`${failed.mark}-failed`]]);
    const unknown = await run(byId, () => h.fakes.payments.behaveNext('timeout-after-accept'), 3);
    expect([unknown.branch, unknown.tags], 'a charge the provider never confirmed').toEqual(['unknown', [`${unknown.mark}-unknown`]]);
    const inOrder = ['first', 'second', 'third'];
    const first = await run(inOrder, () => undefined);
    expect([first.branch, first.tags], 'a paid charge takes the first branch').toEqual(['first', [`${first.mark}-first`]]);
    const second = await run(inOrder, () => h.fakes.payments.failNext({ code: 'card_declined', message: 'Your card was declined.' }));
    expect([second.branch, second.tags], 'a declined charge takes the second').toEqual(['second', [`${second.mark}-second`]]);
  }, 5 * 60_000);

  it('for a call are the ones an Enrollment takes: answered, voicemail, busy, user-no-answer and no-answer, by id', async () => {
    const names = branchesNamed(await kindOf('call'));
    expect(names, "the call kind's line").toEqual(['answered', 'voicemail', 'busy', 'user-no-answer', 'no-answer']);
    const main = await acmeMain(h);
    const kim = h.world.user(KIM).id;
    const softphone = `user:${kim}`;
    const carrier = await carrierAccountOf(h, 'Acme');

    const ourCalls = async (contactId: string): Promise<string[]> => {
      const list = ok<{ conversations: { id: string }[] }>(await rest(h, KIM).call('conversations.list', { filter: { contactId } }), "listing the Contact's conversations");
      const ids: string[] = [];
      for (const conversation of list.conversations) {
        const page = ok<{ messages: { call: { callId: string; direction: string } | null }[] }>(await rest(h, KIM).call('conversations.messages.list', { conversationId: conversation.id, limit: 200 }), 'reading the conversation');
        for (const m of page.messages) if (m.call?.direction === 'outbound') ids.push(m.call.callId);
      }
      return ids;
    };

    const run = async (outcome: (legs: { kimLeg: string; kimAnswers: () => Promise<void>; contactLeg: () => Promise<string> }) => Promise<void>): Promise<{ branch: string | null; tags: string[]; mark: string }> => {
      const callee = await person(h, 'Callee', { ownerId: kim });
      ok(await rest(h, ADMIN).call('consent.record', { contactId: callee.id, destination: { phone: callee.phone }, channel: 'call', purpose: 'marketing', source: 'attack', wording: 'Yes, you may call me.' }), 'recording consent to calls');
      const mark = fresh('rang');
      const steps = branching({ id: fresh('call'), kind: 'call', channelAccountId: main.id, ringFirst: 'owner', detectVoicemail: true }, names, mark);
      const placed = h.fakes.voice.calls.length;
      const enrollment = await enrolIn(steps, callee.id);
      const kimLeg = await until(async () => {
        await h.engine?.settle();
        return h.fakes.voice.calls.slice(placed).find((c) => c.to === softphone || c.legs.some((l) => l.to === softphone))?.id ?? null;
      }, "Kim's softphone to ring");
      const callId = await until(async () => (await ourCalls(callee.id))[0] ?? null, "the step's call in the Contact's conversation");
      await outcome({
        kimLeg,
        kimAnswers: async () => {
          ok(await rest(h, KIM).call('calls.answer', { id: callId }), 'Kim answering');
        },
        contactLeg: () => until(() => Promise.resolve(h.fakes.voice.calls.slice(placed).find((c) => c.to === callee.phone)?.id ?? null), "the carrier's call to the Contact"),
      });
      const stepId = String(steps[0]?.['id']);
      const e = await enrollmentWhen(enrollment, (now) => now.log.some((l) => l.stepId === stepId && l.outcome !== 'waiting') || now.status !== 'active', 'the call step to go on');
      const result = await taken(e.id, stepId, callee.id, mark);
      return { ...result, mark };
    };
    const taking = (result: { branch: string | null; tags: string[]; mark: string }) => [result.branch, result.tags.map((name) => name.slice(result.mark.length + 1))];

    const answered = await run(async ({ kimAnswers, contactLeg }) => {
      await kimAnswers();
      const leg = await contactLeg();
      await h.fakes.voice.answer(leg);
      await h.engine?.settle();
      await h.fakes.voice.hangup(leg);
    });
    expect(taking(answered), 'the Contact answers').toEqual(['answered', ['answered']]);

    const noAnswer = await run(async ({ kimAnswers, contactLeg }) => {
      await kimAnswers();
      await h.fakes.voice.noAnswer(await contactLeg());
    });
    expect(taking(noAnswer), 'the Contact does not answer').toEqual(['no-answer', ['no-answer']]);

    const voicemail = await run(async ({ kimAnswers, contactLeg }) => {
      await kimAnswers();
      await h.fakes.voice.machineAnswers(await contactLeg());
    });
    expect(taking(voicemail), 'an answering machine answers').toEqual(['voicemail', ['voicemail']]);

    const userNoAnswer = await run(async ({ kimLeg }) => {
      await h.fakes.voice.noAnswer(kimLeg);
    });
    expect(taking(userNoAnswer), 'Kim does not answer, so the Contact is never called').toEqual(['user-no-answer', ['user-no-answer']]);

    const busy = await run(async ({ kimAnswers, contactLeg }) => {
      await kimAnswers();
      const posted = await signed(h, carrier, eventBody('call', { carrierCallId: await contactLeg(), event: 'busy' }));
      must(posted.status >= 200 && posted.status < 300, `the carrier's busy event is taken: ${JSON.stringify(posted)}`);
    });
    expect(taking(busy), "the Contact's line is busy").toEqual(['busy', ['busy']]);
  }, 8 * 60_000);
});
