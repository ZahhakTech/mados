// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: MIT

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BROAD, COMMON, planImpacted } from '../impacted.mjs';
import { changedFiles, listPackages } from '../lib.mjs';

type Files = Record<string, string>;

const src = (...lines: string[]) => `${lines.join('\n')}\n`;

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const manifest = (dir: string) => ({ [`${dir}/package.json`]: `${JSON.stringify({ name: `@mados/${path.basename(dir)}`, type: 'module', exports: { '.': './src/index.ts' } })}\n` });

function repository(files: Files) {
  const root = mkdtempSync(path.join(tmpdir(), 'impacted-'));
  const write = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write('pnpm-workspace.yaml', 'packages:\n  - packages/modules/*\n  - packages/platform/*\n');
  write('.gitignore', 'node_modules\n*.scratch.test.ts\n*.scratch.test.tsx\n');
  for (const [file, text] of Object.entries(files)) write(file, text);
  git(root, 'init', '--quiet', '--initial-branch=main');
  git(root, 'config', 'user.name', 'Impacted Tester');
  git(root, 'config', 'user.email', 'impacted@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'base');
  const edit = (file: string, from: string, to: string) => {
    const text = readFileSync(path.join(root, file), 'utf8');
    if (text.split(from).length !== 2) throw new Error(`${file} holds ${JSON.stringify(from)} ${text.split(from).length - 1} times, not once`);
    write(file, text.replace(from, to));
  };
  const plan = () => {
    const changed = changedFiles(root, 'main');
    if (!changed) throw new Error('no main to plan against');
    return planImpacted({ root, base: 'main', changed, packages: listPackages(root) });
  };
  return { root, write, edit, plan };
}

const saved = { ...process.env };
beforeAll(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('GIT_')) delete process.env[name];
  const empty = path.join(mkdtempSync(path.join(tmpdir(), 'impacted-config-')), 'gitconfig');
  writeFileSync(empty, '');
  process.env['GIT_CONFIG_GLOBAL'] = empty;
  process.env['GIT_CONFIG_NOSYSTEM'] = '1';
});
afterAll(() => {
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
});

const PHONE = 'packages/modules/phone';

const phoneFactory: Files = {
  ...manifest(PHONE),
  [`${PHONE}/src/index.ts`]: src(
    "import { eventTools, numberTools } from './tools/events.ts';",
    '',
    'export function phoneTools() {',
    '  return [...eventTools(), ...numberTools];',
    '}',
  ),
  [`${PHONE}/src/tools/events.ts`]: src(
    'export interface Tool {',
    '  name: string;',
    '  title: string;',
    '  run: (input: { to: string }) => Promise<unknown>;',
    '}',
    '',
    'export function eventTools(): Tool[] {',
    '  /**',
    '   * The legs a target rings, and what the carrier does with them.',
    '   */',
    '  function route(to: string): string {',
    "    const legs = [`user:${to}`];",
    "    return legs.join(',');",
    '  }',
    '',
    '  // Every inbound event of a call.',
    '  return [',
    '    {',
    "      name: 'phone.calls.inbound',",
    "      title: 'Take an inbound call',",
    '      run: async (input) => route(input.to),',
    '    },',
    '    {',
    "      name: 'phone.calls.status',",
    "      title: 'Follow a call',",
    '      run: async (input) => ({ to: input.to }),',
    '    },',
    '  ];',
    '}',
    '',
    'export const numberTools: Tool[] = [',
    '  {',
    "    name: 'phone.numbers.list',",
    "    title: 'List the numbers',",
    '    run: async () => [],',
    '  },',
    '];',
  ),
};

const phoneTyped: Files = {
  ...manifest(PHONE),
  [`${PHONE}/src/calls.ts`]: src('export interface Target {', '  to: string;', '}', '', 'export const RING_SECONDS = 20;'),
  [`${PHONE}/src/tools/events.ts`]: src(
    "import { RING_SECONDS, type Target } from '../calls.ts';",
    '',
    'export function eventTools() {',
    "  const route = (target: Target): string => `user:${target.to}:${RING_SECONDS}`;",
    '  return [',
    '    {',
    "      name: 'phone.calls.inbound',",
    "      title: 'Take an inbound call',",
    '      run: async (input: { to: string }) => route({ to: input.to }),',
    '    },',
    '    {',
    "      name: 'phone.calls.status',",
    "      title: 'Follow a call',",
    '      run: async (input: { to: string }) => ({ to: input.to }),',
    '    },',
    '  ];',
    '}',
    '',
    'export const numberTools = [',
    '  {',
    "    name: 'phone.numbers.list',",
    "    title: 'List the numbers',",
    '    run: async () => [],',
    '  },',
    '];',
  ),
};

const RECORD_CORE = 'packages/platform/record-core';
const PAYMENTS = 'packages/modules/payments';
const CONTACTS = 'packages/modules/contacts';
const COMPANIES = 'packages/modules/companies';
const BILLING = 'packages/modules/billing';

const hooks: Files = {
  ...manifest(RECORD_CORE),
  [`${RECORD_CORE}/src/index.ts`]: src(
    "export { followMerge, hooksOf, registerKindHooks, timelineOf } from './hooks.ts';",
    "export type { KindHooks, RecordMerge } from './hooks.ts';",
  ),
  [`${RECORD_CORE}/src/hooks.ts`]: src(
    'export interface RecordMerge {',
    '  kind: string;',
    '  keptId: string;',
    '  mergedId: string;',
    '}',
    '',
    'export interface KindHooks {',
    '  merged?: (merge: RecordMerge) => Promise<void>;',
    '  timeline?: (recordId: string) => Promise<string[]>;',
    '}',
    '',
    'const registered = new Map<string, KindHooks>();',
    '',
    "/** Registers a kind's hooks. A module calls it when it is created. */",
    'export function registerKindHooks(kind: string, hooks: KindHooks): void {',
    '  registered.set(kind, hooks);',
    '}',
    '',
    'export function hooksOf(kind: string): KindHooks | undefined {',
    '  return registered.get(kind);',
    '}',
    '',
    "/** Every kind's timeline entries for a Record. */",
    'export async function timelineOf(recordId: string): Promise<string[]> {',
    '  const out: string[] = [];',
    '  // Not hooks.merged: what a merge moved shows here once it has moved.',
    '  for (const hooks of registered.values()) if (hooks.timeline) out.push(...(await hooks.timeline(recordId))); /* hooks.merged?.() */',
    '  return out;',
    '}',
    '',
    "/** Moves every module's objects keyed by the Record merged away to the kept one. */",
    'export async function followMerge(merge: RecordMerge): Promise<void> {',
    '  for (const hooks of registered.values()) await hooks.merged?.(merge);',
    '}',
  ),
  ...manifest(PAYMENTS),
  [`${PAYMENTS}/src/index.ts`]: src(
    "import { registerKindHooks } from '@mados/record-core';",
    "import { followPaymentsMerge } from './merge.ts';",
    "import { productHooks } from './products.ts';",
    "import { invoiceTools } from './tools/invoices.ts';",
    '',
    'export function createPayments() {',
    "  registerKindHooks('product', productHooks);",
    "  registerKindHooks('invoice', { merged: followPaymentsMerge });",
    '  return { tools: invoiceTools() };',
    '}',
  ),
  [`${PAYMENTS}/src/merge.ts`]: src(
    "import type { RecordMerge } from '@mados/record-core';",
    '',
    '/** What Payments keeps for a Contact merged away moves to the kept one. */',
    'export async function followPaymentsMerge(merge: RecordMerge): Promise<void> {',
    '  const moved = [merge.mergedId, merge.keptId];',
    "  if (moved.length !== 2) throw new Error('a merge moves one Contact onto another');",
    '}',
  ),
  [`${PAYMENTS}/src/products.ts`]: src(
    "import type { KindHooks } from '@mados/record-core';",
    '',
    'function hooksFor(kind: string): KindHooks {',
    '  return { timeline: async (recordId) => [`${kind}:${recordId}`] };',
    '}',
    '',
    '/** Products show on the timeline of the Records they were sold to. */',
    "export const productHooks = hooksFor('product');",
  ),
  [`${PAYMENTS}/src/tools/invoices.ts`]: src(
    'export function invoiceTools() {',
    '  return [',
    '    {',
    "      name: 'payments.invoices.create',",
    "      title: 'Create an invoice',",
    '      run: async (input: { amount: number }) => ({ amount: input.amount }),',
    '    },',
    '  ];',
    '}',
  ),
  ...manifest(CONTACTS),
  [`${CONTACTS}/src/tools/merge.ts`]: src(
    "import { followMerge } from '@mados/record-core';",
    '',
    'export function mergeTools() {',
    '  return [',
    '    {',
    "      name: 'contacts.merge.preview',",
    "      title: 'Preview a merge of two Contacts',",
    '      run: async (input: { keptId: string; mergedId: string }) => ({ ...input, blockers: [] }),',
    '    },',
    '    {',
    "      name: 'contacts.merge.apply',",
    "      title: 'Merge two Contacts',",
    '      run: async (input: { keptId: string; mergedId: string }) => {',
    "        await followMerge({ kind: 'contact', ...input });",
    '        return { kept: input.keptId };',
    '      },',
    '    },',
    '  ];',
    '}',
  ),
  [`${CONTACTS}/src/tools/timeline.ts`]: src(
    "import { timelineOf } from '@mados/record-core';",
    '',
    'export const timelineTools = [',
    '  {',
    "    name: 'contacts.timeline.list',",
    '    title: "List a Contact\'s timeline",',
    '    // What a merge moves (hooks.merged) shows here once it has moved.',
    '    run: async (input: { contactId: string }) => timelineOf(input.contactId),',
    '  },',
    '];',
  ),
  ...manifest(COMPANIES),
  [`${COMPANIES}/src/tools/merge.ts`]: src(
    "import { followMerge } from '@mados/record-core';",
    '',
    'export const mergeTools = [',
    '  {',
    "    name: 'companies.merge.apply',",
    "    title: 'Merge two Companies',",
    '    run: async (input: { keptId: string; mergedId: string }) => {',
    "      await followMerge({ kind: 'company', ...input });",
    '      return { kept: input.keptId };',
    '    },',
    '  },',
    '];',
  ),
  ...manifest(BILLING),
  [`${BILLING}/src/tools/billing.ts`]: src(
    "import { registerKindHooks } from '@mados/record-core';",
    '',
    'export function billingTools() {',
    "  registerKindHooks('subscription', { timeline: async () => [] });",
    '  return [',
    '    {',
    "      name: 'billing.get',",
    "      title: 'Read the billing details',",
    "      run: async () => ({ plan: 'pro' }),",
    '    },',
    '  ];',
    '}',
  ),
};

const NOTES = 'packages/modules/notes';

const notes = (scratch: boolean): Files => {
  const test = src(
    "import { expect, it } from 'vitest';",
    "import { notesTools } from '../src/tools/notes.ts';",
    '',
    "it('trims the body', async () => {",
    "  expect(notesTools[0]?.name).toBe('notes.items.create');",
    "  expect(await notesTools[0]?.run({ body: ' hi ' })).toEqual({ body: 'hi' });",
    '});',
  );
  return {
    ...manifest(NOTES),
    [`${NOTES}/src/tools/notes.ts`]: src(
      'export const notesTools = [',
      '  {',
      "    name: 'notes.items.create',",
      "    title: 'Write a note',",
      '    run: async (input: { body: string }) => ({ body: input.body.trim() }),',
      '  },',
      '];',
    ),
    [`${NOTES}/test/notes.test.ts`]: test,
    ...(scratch ? { [`${NOTES}/test/notes.scratch.test.ts`]: test } : {}),
  };
};

describe('check:impacted plans the changes that planned nothing', () => {
  it('a line changed in a tool factory before its first definition picks every tool the factory defines, and no other', { timeout: 30_000 }, () => {
    const repo = repository(phoneFactory);
    repo.edit(`${PHONE}/src/tools/events.ts`, "return legs.join(',');", "return legs.join(';');");

    const plan = repo.plan();

    expect(plan.tools).toEqual(['phone.calls.inbound', 'phone.calls.status']);
  });

  it('a tool named by a constant, imported by name or declared in its file, is a tool', { timeout: 30_000 }, () => {
    const repo = repository({
      ...manifest('packages/modules/workflows'),
      'packages/modules/workflows/src/timed.ts': src('/** The tool the engine hands a timed step to when it comes due. */', "export const TIMED_TOOL = 'workflows.timed.fire';"),
      'packages/modules/workflows/src/tools/timed.ts': src(
        "import { TIMED_TOOL } from '../timed.ts';",
        '',
        'export function timedTools() {',
        '  return [',
        '    {',
        '      name: TIMED_TOOL,',
        "      title: 'Fire a timed step',",
        '      run: async () => ({ fired: true }),',
        '    },',
        '    {',
        "      name: 'workflows.steps.list',",
        "      title: 'List the steps',",
        '      run: async () => [],',
        '    },',
        '  ];',
        '}',
      ),
      ...manifest('packages/modules/calls'),
      'packages/modules/calls/src/tools/fallback.ts': src(
        "const CALL_FALLBACK = 'calls.fallback';",
        '',
        'export const fallbackTools = [',
        '  {',
        "    name: 'calls.queue.list',",
        "    title: 'List the call queue',",
        '    run: async () => [],',
        '  },',
        '  {',
        '    name: CALL_FALLBACK,',
        "    title: 'Fall back when no one answers',",
        "    run: async () => ({ to: 'voicemail' }),",
        '  },',
        '];',
      ),
    });
    repo.edit('packages/modules/workflows/src/tools/timed.ts', 'fired: true', 'fired: true, late: false');
    repo.edit('packages/modules/calls/src/tools/fallback.ts', "to: 'voicemail'", "to: 'sms'");

    const plan = repo.plan();

    expect(plan.tools).toEqual(['calls.fallback', 'workflows.timed.fire']);
  });

  it("a changed hook given to a registrar reaches the tools that read it back (payments' merge follower: contacts.merge.apply and companies.merge.apply)", { timeout: 30_000 }, () => {
    const repo = repository(hooks);
    repo.edit(`${PAYMENTS}/src/merge.ts`, 'const moved = [merge.mergedId, merge.keptId];', 'const moved = [merge.mergedId, merge.keptId].filter(Boolean);');

    const plan = repo.plan();

    expect(plan.tools).toContain('contacts.merge.apply');
    expect(plan.tools).toContain('companies.merge.apply');
    expect(plan.why['contacts.merge.apply']).toContain(`${PAYMENTS}/src/merge.ts`);
    expect(plan.tools).not.toContain('contacts.merge.preview');
    expect(plan.tools).not.toContain('payments.invoices.create');
  });

  it('a scratch test git ignores is never planned, though it imports the changed file and names its tool', { timeout: 30_000 }, () => {
    const repo = repository(notes(true));
    expect(git(repo.root, 'ls-files', `${NOTES}/test`)).toBe(`${NOTES}/test/notes.test.ts`);
    repo.edit(`${NOTES}/src/tools/notes.ts`, 'input.body.trim()', 'input.body.trim().slice(0, 500)');

    const plan = repo.plan();

    expect(plan.tools).toEqual(['notes.items.create']);
    expect(plan.tests[NOTES]).toEqual(['test/notes.test.ts']);
  });
});

describe('check:impacted plans no more than the change reaches', () => {
  it("a type changed alone does not fire the factory rule, though the factory's helper names it; a value the helper names does", { timeout: 30_000 }, () => {
    const typeOnly = repository(phoneTyped);
    typeOnly.edit(`${PHONE}/src/calls.ts`, '  to: string;\n', '  to: string;\n  label?: string;\n');
    expect(typeOnly.plan().tools).toEqual([]);

    const value = repository(phoneTyped);
    value.edit(`${PHONE}/src/calls.ts`, 'RING_SECONDS = 20', 'RING_SECONDS = 30');
    expect(value.plan().tools).toEqual(['phone.calls.inbound', 'phone.calls.status']);
  });

  it('a `.merged` inside a comment reads nothing: the timeline that mentions it there is not reached by a merge follower', { timeout: 30_000 }, () => {
    const repo = repository(hooks);
    repo.edit(`${PAYMENTS}/src/merge.ts`, 'const moved = [merge.mergedId, merge.keptId];', 'const moved = [merge.mergedId, merge.keptId].filter(Boolean);');

    const plan = repo.plan();

    expect(plan.tools).toContain('contacts.merge.apply');
    expect(plan.tools).not.toContain('contacts.timeline.list');
  });

  it('an object with no title is no tool: a call naming conversations.send inside a tool changes only that tool', { timeout: 30_000 }, () => {
    const repo = repository({
      ...manifest(PHONE),
      [`${PHONE}/src/tools/missed.ts`]: src(
        'export function missedTools(call: (request: { name: string; input: unknown }) => Promise<void>) {',
        '  return [',
        '    {',
        "      name: 'phone.calls.missed',",
        "      title: 'Note a missed call',",
        '      run: async (input: { from: string }) => {',
        "        await call({ name: 'conversations.send', input: { to: input.from, body: 'Sorry we missed you' } });",
        "        return { title: 'Missed call', from: input.from };",
        '      },',
        '    },',
        '  ];',
        '}',
      ),
    });
    repo.edit(`${PHONE}/src/tools/missed.ts`, 'Sorry we missed you', 'We will call you back');

    const plan = repo.plan();

    expect(plan.tools).toEqual(['phone.calls.missed']);
  });

  it("a registrar not itself changed is not marked: hooks it keeps under no known key reach every reader of its collection, never the registrar's other callers", { timeout: 30_000 }, () => {
    const repo = repository(hooks);
    repo.edit(`${PAYMENTS}/src/products.ts`, '[`${kind}:${recordId}`]', '[`${kind}/${recordId}`]');

    const plan = repo.plan();

    expect(plan.tools).toEqual(['companies.merge.apply', 'contacts.merge.apply', 'contacts.timeline.list']);
    expect(plan.tools).not.toContain('billing.get');
  });
});

describe('check:impacted reads changed lines whatever the git configuration', () => {
  it("plans the same with diff.mnemonicPrefix set in the repository's own configuration", { timeout: 30_000 }, () => {
    const repo = repository(notes(false));
    repo.edit(`${NOTES}/src/tools/notes.ts`, 'input.body.trim()', 'input.body.trim().slice(0, 500)');
    const before = repo.plan();
    expect(before.tools).toEqual(['notes.items.create']);
    expect(before.tests[NOTES]).toEqual(['test/notes.test.ts']);

    git(repo.root, 'config', 'diff.mnemonicPrefix', 'true');
    expect(git(repo.root, 'diff', 'HEAD')).toContain(`+++ w/${NOTES}/src/tools/notes.ts`);

    expect(repo.plan()).toEqual(before);
  });
});

const WORKFLOWS = 'packages/modules/workflows';
const ENGINE = 'packages/platform/engine';
const TESTS = 'tests';

const attacks: Files = {
  'pnpm-workspace.yaml': 'packages:\n  - packages/modules/*\n  - packages/platform/*\n  - tests\n',
  ...manifest(TESTS),
  [`${TESTS}/src/harness.ts`]: src(
    '/** A harness for the attacks: each call goes through the tool layer. */',
    'export async function harness() {',
    '  return { call: async (name: string, input: unknown) => ({ name, input }) };',
    '}',
  ),
};

const attack = (...body: string[]) =>
  src("import { it } from 'vitest';", "import { harness } from '../src/harness.ts';", '', "it('holds', async () => {", '  const h = await harness();', ...body.map((l) => `  ${l}`), '});');

const contactsContext: Files = {
  [`${CONTACTS}/src/context.ts`]: src('export interface Context {', '  activity: { event: (e: { type: string; recordKind: string; recordId: string }) => void };', '}'),
};

const trashFile = (erased: boolean) =>
  src(
    "import { workflowTool } from './common.ts';",
    ...(erased ? ["import { ERASED_EVENT } from './wake.ts';"] : []),
    '',
    'export function trashTools() {',
    '  const follow = workflowTool({',
    "    name: 'workflows.enrollments.trash.follow',",
    "    title: 'Hold or let go the Enrollments of a Record in the trash',",
    "    onEvents: ['records.trash.moved'],",
    '    run: async (input: { recordId: string }) => ({ held: [input.recordId] }),',
    '  });',
    '  const purged = workflowTool({',
    "    name: 'workflows.enrollments.purge.follow',",
    "    title: 'End the runs of Records purged for good',",
    "    onEvents: ['records.trash.purged'],",
    '    run: async (input: { recordIds: string[] }) => ({ ended: input.recordIds.length }),',
    '  });',
    ...(erased
      ? [
          '  const erased = workflowTool({',
          "    name: 'workflows.enrollments.erase.follow',",
          '    title: "End an erased Contact\'s runs",',
          '    onEvents: [ERASED_EVENT],',
          "    examples: [{ eventId: 'e1', type: ERASED_EVENT, recordKind: 'contact', recordId: 'c1' }],",
          '    run: async (input: { recordId: string }) => ({ ended: [input.recordId].length }),',
          '  });',
          '  return [follow, purged, erased];',
        ]
      : ['  return [follow, purged];']),
    '}',
  );

const erasure = (erased: boolean): Files => ({
  ...attacks,
  ...manifest(CONTACTS),
  ...contactsContext,
  [`${CONTACTS}/src/tools/privacy.ts`]: src(
    "import type { Context } from '../context.ts';",
    '',
    "const ERASED = 'contacts.erased';",
    '',
    'export function privacyTools() {',
    '  return [',
    '    {',
    "      name: 'contacts.erase',",
    "      title: 'Erase a Contact',",
    '      run: async (input: { id: string }, context: Context) => {',
    "        context.activity.event({ type: 'contacts.erased', recordKind: 'contact', recordId: input.id });",
    '        return { erased: input.id };',
    '      },',
    '    },',
    '    {',
    "      name: 'contacts.erasures.get',",
    "      title: 'Tell whether an event is an erasure',",
    '      run: async (input: { type: string }) => ({ erasure: input.type === ERASED }),',
    '    },',
    '    {',
    "      name: 'contacts.timeline.list',",
    '      title: "List a Contact\'s timeline",',
    "      examples: [{ type: 'contacts.erased', recordId: 'c1' }],",
    '      run: async (input: { type: string; recordId: string }) => [input.recordId],',
    '    },',
    '    {',
    "      name: 'contacts.notes.list',",
    '      title: "List a Contact\'s notes",',
    '      run: async (input: { id: string }) => {',
    "        // contacts.erase raises { type: 'contacts.erased' }; this only reads what is left.",
    '        return [input.id];',
    '      },',
    '    },',
    '  ];',
    '}',
  ),
  ...manifest(WORKFLOWS),
  [`${WORKFLOWS}/src/tools/common.ts`]: src(
    '/** A Workflows tool as the registry takes it. */',
    'export function workflowTool<T extends { name: string; title: string }>(tool: T): T {',
    '  return tool;',
    '}',
  ),
  [`${WORKFLOWS}/src/tools/wake.ts`]: src(
    "import { workflowTool } from './common.ts';",
    '',
    "/** The event an erasure raises: a run of the erased Contact's ends. */",
    "export const ERASED_EVENT = 'contacts.erased';",
    '',
    'export function wakeTools() {',
    '  return [',
    '    workflowTool({',
    "      name: 'workflows.triggers.fire',",
    "      title: 'Fire the triggers listening for an event',",
    '      onEvents: [ERASED_EVENT],',
    '      run: async (input: { recordId: string }) => ({ fired: [input.recordId] }),',
    '    }),',
    '  ];',
    '}',
  ),
  [`${WORKFLOWS}/src/tools/trash.ts`]: trashFile(erased),
  [`${TESTS}/test/attack-workflows-enrol-trash.test.ts`]: attack(
    '// Erased while enrolled: contacts.erased reaches every Enrollment of hers, whatever its state.',
    "await h.call('contacts.erase', { id: 'c1' });",
  ),
  [`${TESTS}/test/attack-contacts-erasure.test.ts`]: attack("await h.call('contacts.erase', { id: 'c1' });"),
  [`${TESTS}/test/attack-erasure-proof.test.ts`]: attack("await h.call('engine.append', { type: 'contacts.erased', recordId: 'c1' });"),
  [`${TESTS}/test/attack-workflows-erasure-get.test.ts`]: attack("await h.call('contacts.erasures.get', { type: 'contacts.created' });"),
  [`${TESTS}/test/attack-workflows-timeline.test.ts`]: attack("await h.call('contacts.timeline.list', { recordId: 'c1' });"),
  [`${TESTS}/test/attack-workflows-notes.test.ts`]: attack("await h.call('contacts.notes.list', { id: 'c1' });"),
  [`${TESTS}/test/attack-workflows-triggers.test.ts`]: attack("await h.call('workflows.triggers.fire', { recordId: 'c1' });"),
});

const timed: Files = {
  ...attacks,
  ...manifest(ENGINE),
  [`${ENGINE}/src/index.ts`]: src(
    '/** A due event: at `at`, the engine hands it to `tool`. */',
    'export interface DueEvent {',
    '  key: string;',
    '  type: string;',
    '  at: Date;',
    '  tool?: string;',
    '  data: Record<string, unknown>;',
    '}',
    '',
    'export async function scheduleEvent(db: unknown, event: DueEvent): Promise<void> {',
    '  if (!db) throw new Error(`no database to keep ${event.key}`);',
    '}',
  ),
  ...manifest(WORKFLOWS),
  [`${WORKFLOWS}/src/timed.ts`]: src(
    "import { scheduleEvent } from '@mados/engine';",
    '',
    '/** The tool the engine hands a timed trigger to when it comes due, and the event it hands it. */',
    "export const TIMED_TOOL = 'workflows.timed.fire';",
    "export const TIMED_EVENT = 'workflows.timed.due';",
    '',
    "/** Keeps the due event of a workflow's next scheduled start. */",
    'export async function keepTimedEvent(db: unknown, workflowId: string, at: Date): Promise<void> {',
    '  await scheduleEvent(db, { key: `workflows.timed:${workflowId}`, type: TIMED_EVENT, at, tool: TIMED_TOOL, data: { workflowId } });',
    '}',
  ),
  [`${WORKFLOWS}/src/tools/timed.ts`]: src(
    "import { TIMED_TOOL } from '../timed.ts';",
    '',
    'export const timedTools = [',
    '  {',
    '    name: TIMED_TOOL,',
    "    title: 'Start the runs a schedule has due',",
    '    run: async (input: { workflowId: string }) => ({ started: [input.workflowId] }),',
    '  },',
    '];',
  ),
  [`${WORKFLOWS}/src/tools/publish.ts`]: src(
    "import { keepTimedEvent } from '../timed.ts';",
    '',
    'export const publishTools = [',
    '  {',
    "    name: 'workflows.publish',",
    "    title: 'Publish a workflow',",
    '    run: async (input: { id: string; at: string }, db: unknown) => {',
    '      await keepTimedEvent(db, input.id, new Date(input.at));',
    '      return { published: input.id };',
    '    },',
    '  },',
    '  {',
    "    name: 'workflows.unpublish',",
    "    title: 'Unpublish a workflow',",
    '    run: async (input: { id: string }) => ({ unpublished: input.id }),',
    '  },',
    '];',
  ),
  [`${TESTS}/test/attack-workflows-schedule-start.test.ts`]: attack(
    "await h.call('workflows.publish', { id: 'w1', at: '2026-11-23T09:00:00Z' });",
    "await h.call('engine.clock.advance', { to: '2026-11-23T09:00:00Z' });",
  ),
  [`${TESTS}/test/attack-workflows-due.test.ts`]: attack("await h.call('engine.pending.list', { type: 'workflows.timed.due' });"),
  [`${TESTS}/test/attack-calendars-publish.test.ts`]: attack("await h.call('workflows.publish', { id: 'w1', at: '2026-11-23T09:00:00Z' });"),
  [`${TESTS}/test/attack-workflows-unpublish.test.ts`]: attack("await h.call('workflows.unpublish', { id: 'w1' });"),
};

const updatedByWorkflows = ['test/attack-workflows-updated-0.test.ts', 'test/attack-workflows-updated-1.test.ts', 'test/attack-workflows-updated-2.test.ts'];

const updates = (raisers: number, quoting: number): Files => ({
  ...attacks,
  ...manifest(CONTACTS),
  ...contactsContext,
  [`${CONTACTS}/src/tools/fields.ts`]: src(
    "import type { Context } from '../context.ts';",
    '',
    'export function fieldTools() {',
    '  return [',
    ...Array.from({ length: raisers }, (_, i) => [
      '    {',
      `      name: 'contacts.fields.set-${i}',`,
      `      title: 'Set field ${i}',`,
      '      run: async (input: { id: string }, context: Context) => {',
      "        context.activity.event({ type: 'contacts.updated', recordKind: 'contact', recordId: input.id });",
      '        return { id: input.id };',
      '      },',
      '    },',
    ]).flat(),
    '  ];',
    '}',
  ),
  ...manifest(WORKFLOWS),
  [`${WORKFLOWS}/src/tools/wake.ts`]: src(
    "const UPDATED = 'contacts.updated';",
    '',
    'export const wakeTools = [',
    '  {',
    "    name: 'workflows.triggers.fire',",
    "    title: 'Fire the triggers listening for an event',",
    '    onEvents: [UPDATED],',
    '    run: async (input: { recordId: string }) => ({ fired: [input.recordId] }),',
    '  },',
    '];',
  ),
  ...Object.fromEntries(
    Array.from({ length: quoting }, (_, i) => [
      `${TESTS}/${updatedByWorkflows[i] ?? `test/attack-sites-updated-${i}.test.ts`}`,
      attack(`await h.call('engine.append', { type: 'contacts.updated', recordId: 'c${i}' });`),
    ]),
  ),
  [`${TESTS}/test/attack-workflows-fields.test.ts`]: attack("await h.call('contacts.fields.set-0', { id: 'c1' });"),
});

const changeTriggers = (repo: ReturnType<typeof repository>) => repo.edit(`${WORKFLOWS}/src/tools/wake.ts`, 'fired: [input.recordId]', 'fired: [input.recordId].filter(Boolean)');

describe('check:impacted plans the tests of a tool the platform hands work to, which no test names', () => {
  it("a change to a tool handed an event (onEvents, by a constant it imports) plans the tests quoting the event, and those named after its module naming a tool that raises it, not another module's", { timeout: 30_000 }, () => {
    const repo = repository(erasure(true));
    repo.edit(`${WORKFLOWS}/src/tools/trash.ts`, '({ ended: [input.recordId].length })', '({ ended: [input.recordId].filter(Boolean).length })');

    const plan = repo.plan();
    const planned = plan.tests[TESTS] ?? [];

    expect(plan.tools).toEqual(['workflows.enrollments.erase.follow']);
    expect(planned).toContain('test/attack-erasure-proof.test.ts');
    expect(plan.why[`${TESTS}/test/attack-erasure-proof.test.ts`]).toContain('contacts.erased');
    expect(planned).toContain('test/attack-workflows-enrol-trash.test.ts');
    expect(plan.why[`${TESTS}/test/attack-workflows-enrol-trash.test.ts`]).toMatch(/\bcontacts\.erase\b.*\braises contacts\.erased\b/);
    expect(planned).not.toContain('test/attack-contacts-erasure.test.ts');
  });

  it("a change to a due event's tool (scheduleEvent with type: and tool: constants, in a helper a publish tool calls) plans the tests quoting its type, and those named after its module naming the publish tool", { timeout: 30_000 }, () => {
    const repo = repository(timed);
    repo.edit(`${WORKFLOWS}/src/tools/timed.ts`, 'started: [input.workflowId]', 'started: [input.workflowId].filter(Boolean)');

    const plan = repo.plan();

    expect(plan.tools).toEqual(['workflows.timed.fire']);
    expect(plan.tests[TESTS]).toEqual(['test/attack-workflows-due.test.ts', 'test/attack-workflows-schedule-start.test.ts']);
    expect(plan.why[`${TESTS}/test/attack-workflows-due.test.ts`]).toContain('workflows.timed.due');
    expect(plan.why[`${TESTS}/test/attack-workflows-schedule-start.test.ts`]).toMatch(/\bworkflows\.publish\b.*\braises workflows\.timed\.due\b/);
  });

  it("Workflows' tools/trash.ts given a new job on contacts.erased (its erase.follow) plans attack-workflows-enrol-trash, which erases with contacts.erase", { timeout: 30_000 }, () => {
    const repo = repository(erasure(false));
    repo.write(`${WORKFLOWS}/src/tools/trash.ts`, trashFile(true));
    expect(git(repo.root, 'diff', '--name-only')).toBe(`${WORKFLOWS}/src/tools/trash.ts`);

    const plan = repo.plan();

    expect(plan.tools).toContain('workflows.enrollments.erase.follow');
    expect(plan.tests[TESTS]).toEqual(['test/attack-erasure-proof.test.ts', 'test/attack-workflows-enrol-trash.test.ts']);
    expect(plan.why[`${TESTS}/test/attack-workflows-enrol-trash.test.ts`]).toMatch(/\bcontacts\.erase\b.*\braises contacts\.erased\b/);
  });

  it("a comment holding a colon above a listener's onEvents, or above a due event's tool:, hides none of its events", { timeout: 30_000 }, () => {
    const commented = (text: string, line: string, note: string) => {
      if (text.split(line).length !== 2) throw new Error(`the fixture holds ${JSON.stringify(line)} ${text.split(line).length - 1} times, not once`);
      const indent = /^\s*/.exec(line)?.[0] ?? '';
      return text.replace(line, `${indent}// ${note}\n${line}`);
    };
    const listener = repository({
      ...erasure(true),
      [`${WORKFLOWS}/src/tools/trash.ts`]: commented(trashFile(true), '    onEvents: [ERASED_EVENT],', 'Each erasure: the platform hands it here once.'),
    });
    listener.edit(`${WORKFLOWS}/src/tools/trash.ts`, '({ ended: [input.recordId].length })', '({ ended: [input.recordId].filter(Boolean).length })');
    expect(listener.plan().tests[TESTS]).toEqual(['test/attack-erasure-proof.test.ts', 'test/attack-workflows-enrol-trash.test.ts']);

    const timedFile = timed[`${WORKFLOWS}/src/timed.ts`] ?? '';
    const due = repository({
      ...timed,
      [`${WORKFLOWS}/src/timed.ts`]: commented(
        timedFile.replace(', tool: TIMED_TOOL, data: { workflowId } });', ',\n    tool: TIMED_TOOL,\n    data: { workflowId },\n  });'),
        '    tool: TIMED_TOOL,',
        'Handed to: the timed tool, when it comes due.',
      ),
    });
    due.edit(`${WORKFLOWS}/src/tools/timed.ts`, 'started: [input.workflowId]', 'started: [input.workflowId].filter(Boolean)');
    expect(due.plan().tests[TESTS]).toEqual(['test/attack-workflows-due.test.ts', 'test/attack-workflows-schedule-start.test.ts']);
  });
});

describe('check:impacted plans no more for an event than its raisers and the tests quoting it', () => {
  it("code naming the event without raising it raises nothing: a type compared with it, another listener's onEvents, an example's input, a comment", { timeout: 30_000 }, () => {
    const repo = repository(erasure(true));
    repo.edit(`${WORKFLOWS}/src/tools/trash.ts`, '({ ended: [input.recordId].length })', '({ ended: [input.recordId].filter(Boolean).length })');

    const planned = repo.plan().tests[TESTS] ?? [];

    expect(planned).toContain('test/attack-workflows-enrol-trash.test.ts');
    expect(planned).not.toContain('test/attack-workflows-erasure-get.test.ts');
    expect(planned).not.toContain('test/attack-workflows-triggers.test.ts');
    expect(planned).not.toContain('test/attack-workflows-timeline.test.ts');
    expect(planned).not.toContain('test/attack-workflows-notes.test.ts');

    const handedNone = repository(erasure(true));
    handedNone.edit(`${CONTACTS}/src/tools/privacy.ts`, 'return [input.id];', 'return [input.id.trim()];');
    expect(handedNone.plan().tests[TESTS]).toEqual(['test/attack-workflows-notes.test.ts']);
  });

  it(`an event more than COMMON (${COMMON}) test files quote plans those named after the listener's module, with a NOTE; at COMMON it plans them all`, { timeout: 30_000 }, () => {
    const many = repository(updates(1, COMMON + 1));
    changeTriggers(many);
    const cut = many.plan();
    expect(cut.tests[TESTS]).toEqual([...updatedByWorkflows, 'test/attack-workflows-fields.test.ts'].sort());
    expect(cut.notes).toContainEqual(expect.stringMatching(new RegExp(`^${COMMON + 1} test files name contacts\\.updated\\b.*\\bkeeps the 3 named after workflows\\b`)));

    const edge = repository(updates(1, COMMON));
    changeTriggers(edge);
    const all = edge.plan();
    expect(all.tests[TESTS]).toHaveLength(COMMON + 1);
    expect(all.tests[TESTS]).toContain('test/attack-sites-updated-3.test.ts');
    expect(all.notes.filter((n) => n.includes('contacts.updated'))).toEqual([]);
  });

  it(`an event more than BROAD (${BROAD}) tools raise plans no test for its raisers, with a NOTE, and still the tests quoting it; at BROAD a raiser's test is planned`, { timeout: 30_000 }, () => {
    const many = repository(updates(BROAD + 1, 3));
    changeTriggers(many);
    const cut = many.plan();
    expect(cut.tests[TESTS]).toEqual(updatedByWorkflows);
    expect(cut.notes).toContainEqual(expect.stringMatching(new RegExp(`^${BROAD + 1} tools raise contacts\\.updated, the event workflows\\.triggers\\.fire is handed; the plan takes no test file for them`)));

    const edge = repository(updates(BROAD, 3));
    changeTriggers(edge);
    expect(edge.plan().tests[TESTS]).toEqual([...updatedByWorkflows, 'test/attack-workflows-fields.test.ts'].sort());
  });
});

describe('deployment script changes', () => {
  const suite = 'tools/agent/test/deploy.test.ts';
  const files = {
    'pnpm-workspace.yaml': 'packages:\n  - tools/agent\n',
    ...manifest('tools/agent'),
    'infra/deploy/deploy.sh': 'exit 0\n',
    'infra/deploy/test/bin/gcloud': 'exit 0\n',
  };

  it.each(['infra/deploy/deploy.sh', 'infra/deploy/test/bin/gcloud'])('selects the fake deployment test for %s', (changed) => {
    const repo = repository({ ...files, [suite]: "it('checks the deployment script', () => {});\n" });
    repo.edit(changed, 'exit 0', 'exit 1');
    expect(repo.plan().tests['tools/agent']).toEqual(['test/deploy.test.ts']);
  });

  it('omits the private deployment suite in a checkout that has no copy of it', () => {
    const repo = repository(files);
    repo.edit('infra/deploy/deploy.sh', 'exit 0', 'exit 1');
    expect(repo.plan().tests['tools/agent'] ?? []).toEqual([]);
  });
});
