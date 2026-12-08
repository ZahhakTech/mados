// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { CODE_TOOLS, code, runCode } from '../_support/code-runtime.ts';
import { OWNER, accountScope } from '../_support/money.ts';
import { fund } from '../_support/phone.ts';
import { sub } from '../_support/platform.ts';
import { usageOf } from '../_support/wallet-tools.ts';
import { KIM, USER, VIEW_ONLY, W, ada, call, done, draft, forbidden, manual, poll, rest, withRole } from '../_support/workflows.ts';

type Line = Awaited<ReturnType<typeof usageOf>>[number];

const QUICK = "async function main() { return { result: 'ok' }; }";

async function codeLines(h: Harness, expect: Expect): Promise<Line[]> {
  return (await usageOf(h, expect, sub(h, 'Acme'), accountScope(h, OWNER))).filter((u) => u.item === W.CODE_USAGE_ITEM);
}

async function newLines(h: Harness, expect: Expect, before: readonly Line[], n: number, what: string): Promise<Line[]> {
  const known = new Set(before.map((l) => l.id));
  return poll(async () => {
    const added = (await codeLines(h, expect)).filter((l) => !known.has(l.id));
    return added.length >= n ? added : null;
  }, what, 30_000);
}

const charged = (line: Line | undefined): number => line?.charge?.amountMicros ?? 0;

export const uses: BindingFile['uses'] = {
  'workflows.code.metering.ac1': [...CODE_TOOLS, 'wallet.usage.list', 'wallet.topups.create'],
  'workflows.code.metering.ac2': ['workflows.create', 'workflows.get', 'workflows.test.step', 'contacts.create', 'wallet.usage.list', 'wallet.topups.create'],
  'workflows.code.metering.ac3': [...CODE_TOOLS, 'wallet.usage.list', 'wallet.topups.create'],
  'workflows.code.metering.ac4': [...CODE_TOOLS, 'wallet.usage.list', 'wallet.topups.create'],
  'workflows.code.metering.ac5': ['workflows.create', 'workflows.get', 'workflows.test.step', 'contacts.create', 'wallet.topups.create'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.code.metering.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const before = await codeLines(h, expect);
    await runCode(h, expect, code(QUICK));
    const added = await newLines(h, expect, before, 1, "the run's usage line");
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const settled = (await codeLines(h, expect)).filter((l) => !before.some((b) => b.id === l.id));
    expect.equal(settled.length, 1, 'one code run line is there');
    expect.ok(charged(added[0]) > 0, `with its charge, got ${JSON.stringify(added[0])}`);
    expect.ok((added[0]?.units ?? 0) > 0, 'its units are the metered milliseconds');
  },

  'workflows.code.metering.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(QUICK);
    const wf = await draft(h, expect, 'Score', manual([step]));
    const a = await ada(h, expect);
    const before = await codeLines(h, expect);
    await withRole(h, KIM, VIEW_ONLY, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) {
        forbidden(expect, await call(d, W.TestStep, { workflowId: wf.id, stepId: step.id, recordId: a.id }), `testing the code step over ${d.surface}`);
      }
    });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect.equal((await codeLines(h, expect)).length, before.length, 'nothing is charged');
  },

  'workflows.code.metering.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const before = await codeLines(h, expect);
    await runCode(h, expect, code('async function main() { for (;;) {} }'));
    const [line] = await newLines(h, expect, before, 1, "the stopped run's usage line");
    expect.ok((line?.units ?? 0) > 0, `the stopped run is charged for the time it used, got ${JSON.stringify(line)}`);
    expect.ok(charged(line) > 0, 'with a charge');
  },

  'workflows.code.metering.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const start = await codeLines(h, expect);
    await runCode(h, expect, code(QUICK), { name: 'Quick' });
    const [quick] = await newLines(h, expect, start, 1, "the quick run's line");
    const middle = await codeLines(h, expect);
    await runCode(h, expect, code("async function main() { await new Promise((resolve) => setTimeout(resolve, 2000)); return { result: 'ok' }; }"), { name: 'Patient' });
    const [waiting] = await newLines(h, expect, middle, 1, "the waiting run's line");
    expect.ok((waiting?.units ?? 0) > (quick?.units ?? 0), `the waiting run is metered more: ${waiting?.units} against ${quick?.units}`);
    expect.ok(charged(waiting) > charged(quick), `and charged more: ${charged(waiting)} against ${charged(quick)} micros`);
  },

  'workflows.code.metering.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(QUICK);
    const wf = await draft(h, expect, 'Score', manual([step]));
    const a = await ada(h, expect);
    const tested = await done(expect, rest(h, USER), W.TestStep, { workflowId: wf.id, stepId: step.id, recordId: a.id }, 'testing the code step on Ada');
    expect.equal(tested.error, null, `the test runs, got ${JSON.stringify(tested)}`);
    expect.ok(tested.cost !== null && tested.cost.amountMicros > 0, `the test result shows its cost, got ${JSON.stringify(tested.cost)}`);
  },
} satisfies Bindings;
