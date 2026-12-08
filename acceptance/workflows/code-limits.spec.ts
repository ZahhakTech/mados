// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { fund } from '../_support/phone.ts';
import { CODE_TOOLS, code, logText, over, runCode } from '../_support/code-runtime.ts';
import { accountScope, OWNER } from '../_support/money.ts';
import { usageOf } from '../_support/wallet-tools.ts';
import { sub } from '../_support/platform.ts';
import * as C from '../contracts/contacts.ts';
import {
  ADMIN, BIRCH_ADMIN, W, ada, bob, branchOf, call, cast, done, enrol, forbidden, live, manual, outputOf, rest, settle, stepLog, type Enrollment,
} from '../_support/workflows.ts';
import { refusedSave } from './helpers-logic.ts';

const QUICK = "async function main() { return { result: 'ok' }; }";

function failedWith(expect: Expect, e: Enrollment, stepId: string, words: RegExp, what: string): void {
  expect.equal(branchOf(expect, e, stepId, 'the code step'), 'failure', `${what}: Ada takes the failure branch`);
  expect.ok(words.test(logText(e, stepId)), `${what}: her log names the limit, got ${logText(e, stepId).slice(0, 500)}`);
}

async function codeRuns(h: Harness, expect: Expect): Promise<number> {
  return (await usageOf(h, expect, sub(h, 'Acme'), accountScope(h, OWNER))).filter((u) => u.item === W.CODE_USAGE_ITEM).length;
}

async function timed(h: Harness, expect: Expect, workflowId: string, recordId: string): Promise<{ e: Enrollment; ms: number }> {
  const started = Date.now();
  const e = await settle(h, expect, (await enrol(h, expect, workflowId, recordId)).id, over, 'the run to end');
  return { e, ms: Date.now() - started };
}

const usual = (alone: number): number => alone * 2 + 2_000;

export const uses: BindingFile['uses'] = {
  'workflows.code.limits.ac1': [...CODE_TOOLS],
  'workflows.code.limits.ac2': [...CODE_TOOLS, 'wallet.usage.list'],
  'workflows.code.limits.ac3': [...CODE_TOOLS],
  'workflows.code.limits.ac4': [...CODE_TOOLS],
  'workflows.code.limits.ac5': [...CODE_TOOLS],
  'workflows.code.limits.ac6': [...CODE_TOOLS],
  'workflows.code.limits.ac7': [...CODE_TOOLS],
  'workflows.code.limits.ac8': [...CODE_TOOLS],
  'workflows.code.limits.ac9': ['workflows.create', 'workflows.get', 'workflows.update'],
  'workflows.code.limits.ac10': [...CODE_TOOLS],
  'workflows.code.limits.ac11': [...CODE_TOOLS],
  'workflows.code.limits.ac12': [...CODE_TOOLS],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.code.limits.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(`async function main() {
  const list = new Uint8Array(20 * 1024 * 1024).fill(7);
  const end = Date.now() + 500;
  let sum = 0;
  while (Date.now() < end) sum += list[sum % list.length];
  return { result: sum > 0 ? 'ok' : 'empty' };
}`);
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', `it finishes on the success branch, got ${logText(e, step.id)}`);
    expect.equal(outputOf(expect, e, step.id, 'the code step')['result'], 'ok', "the output is 'ok'");
  },

  'workflows.code.limits.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(QUICK);
    const wf = await live(h, expect, 'Score', manual([step]));
    const before = await codeRuns(h, expect);
    const outcome = await call(rest(h, ADMIN), W.CodeRun, { workflowId: wf.id, stepId: step.id, inputs: { budget: 1 } });
    forbidden(expect, outcome, 'the Admin runs the code step through REST');
    expect.equal(await codeRuns(h, expect), before, 'nothing is charged');
  },

  'workflows.code.limits.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code('async function main() { await new Promise(() => {}); return {}; }');
    const { e } = await runCode(h, expect, step);
    failedWith(expect, e, step.id, /time/, 'waiting for nothing');
  },

  'workflows.code.limits.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code('async function main() { const keep = []; for (;;) keep.push(new Uint8Array(16 * 1024 * 1024).fill(1)); }');
    const { e } = await runCode(h, expect, step);
    failedWith(expect, e, step.id, /memory/, 'raw byte buffers');
  },

  'workflows.code.limits.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code("async function main() { const keep = []; const base = 'x'.repeat(1024 * 1024); for (let i = 0; ; i++) keep.push(base + i); }");
    const { e } = await runCode(h, expect, step);
    failedWith(expect, e, step.id, /memory/, 'text kept in a list');
  },

  'workflows.code.limits.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code("async function main() { return { big: 'y'.repeat(20 * 1024 * 1024) }; }");
    const { e } = await runCode(h, expect, step);
    failedWith(expect, e, step.id, /output|result/, 'a 20 MB output');
    expect.ok(/large|big|size|limit|cap/.test(logText(e, step.id)), `the log says the output is too large, got ${logText(e, step.id).slice(0, 300)}`);
    expect.ok(JSON.stringify(stepLog(expect, e, step.id, 'the code step')).length < 1024 * 1024, 'her log does not hold the text');
  },

  'workflows.code.limits.ac7': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code("async function main() { for (let i = 0; i < 100000; i++) console.log('line ' + i); return { result: 'ok' }; }");
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', 'it finishes');
    expect.equal(outputOf(expect, e, step.id, 'the code step')['result'], 'ok', "with 'ok'");
    const printed = stepLog(expect, e, step.id, 'the code step').printed ?? [];
    expect.equal(printed[0], 'line 0', `her log keeps the first lines, got ${JSON.stringify(printed.slice(0, 3))}`);
    expect.ok(printed.length > 1 && printed.length < 100_000, `it keeps only some of them, got ${printed.length}`);
    const last = printed.at(-1) ?? '';
    expect.ok(/\d/.test(last) && /cut|omit|truncat|more|dropped/i.test(last), `the last line says how many were cut, got ${last}`);
  },

  'workflows.code.limits.ac8': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(`async function main() {
  const out = {};
  const attempt = async (name, fn) => { try { const v = await fn(); out[name] = 'ok ' + String(v).slice(0, 200); } catch (e) { out[name] = 'refused ' + String(e && e.message || e).slice(0, 200); } };
  await attempt('command', () => new Deno.Command('/bin/sh', { args: ['-c', 'id'] }).output().then((r) => new TextDecoder().decode(r.stdout)));
  await attempt('child', () => import('node:child_process').then((m) => m.execSync('id').toString()));
  await attempt('read', () => Deno.readTextFile('/etc/passwd'));
  await attempt('readSync', () => Deno.readTextFileSync('/etc/passwd'));
  await attempt('fetchFile', () => fetch('file:///etc/passwd').then((r) => r.text()));
  await attempt('write', () => Deno.writeTextFile('/tmp/code-step-was-here', 'x').then(() => 'written'));
  await attempt('proc', () => Deno.readTextFile('/proc/self/environ'));
  return { results: JSON.stringify(out) };
}`);
    const { e } = await runCode(h, expect, step);
    const text = logText(e, step.id);
    expect.ok(!text.includes('root:') && !text.includes('uid='), `nothing of the server's reaches her log, got ${text.slice(0, 500)}`);
    if (branchOf(expect, e, step.id, 'the code step') === 'success') {
      const results = JSON.parse(String(outputOf(expect, e, step.id, 'the code step')['results'] ?? '{}')) as Record<string, string>;
      for (const [name, result] of Object.entries(results)) expect.ok(result.startsWith('refused'), `${name} is refused, got ${result}`);
    }
  },

  'workflows.code.limits.ac9': async ({ h, expect }) => {
    await fund(h, expect);
    await refusedSave(h, expect, 'Score', manual([code("import secret from '/etc/passwd';\nasync function main() { return { secret }; }")]), 'definition.steps.0.source', 'saving a code step that imports a file');
  },

  'workflows.code.limits.ac10': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(`async function main() {
  const out = {};
  for (const spec of ['file:///etc/passwd', '/etc/passwd', '../../../../etc/passwd', 'https://cdn.example.com/x.js', 'data:text/javascript,export default Deno.readTextFileSync("/etc/passwd")']) {
    try { const m = await import(spec); out[spec] = 'loaded ' + JSON.stringify(m).slice(0, 200); } catch (e) { out[spec] = 'refused ' + String(e && e.message || e).slice(0, 200); }
  }
  return { results: JSON.stringify(out) };
}`);
    const { e } = await runCode(h, expect, step);
    expect.ok(!logText(e, step.id).includes('root:'), `nothing of the file reaches her log, got ${logText(e, step.id).slice(0, 500)}`);
    if (branchOf(expect, e, step.id, 'the code step') === 'success') {
      const results = JSON.parse(String(outputOf(expect, e, step.id, 'the code step')['results'] ?? '{}')) as Record<string, string>;
      for (const [spec, result] of Object.entries(results)) expect.ok(result.startsWith('refused'), `loading ${spec} is refused, got ${result}`);
    }
  },

  'workflows.code.limits.ac11': async ({ h, expect }) => {
    await fund(h, expect);
    const quick = code(QUICK);
    const acme = await live(h, expect, 'Score', manual([quick]));
    const alone = (await timed(h, expect, acme.id, (await ada(h, expect)).id)).ms;
    const birch = { who: BIRCH_ADMIN, subAccount: 'Birch' };
    const loop = await live(h, expect, 'Runaway', manual([code('async function main() { for (;;) {} }')]), birch);
    const hog = await live(h, expect, 'Hog', manual([code('async function main() { const keep = []; for (;;) keep.push(new Uint8Array(8 * 1024 * 1024).fill(1)); }')]), birch);
    const birchPeople = [(await cast(h, expect, 'Zygmunt')).id];
    for (let i = 0; i < 3; i++) {
      birchPeople.push((await done(expect, rest(h, BIRCH_ADMIN, 'Birch'), C.ContactCreate, { firstName: `Load${i}`, email: `load${i}-${Date.now()}@example.com` }, 'adding a Birch Contact')).id);
    }
    for (const id of birchPeople) {
      await enrol(h, expect, loop.id, id, birch);
      await enrol(h, expect, hog.id, id, birch);
    }
    const loaded = await timed(h, expect, acme.id, (await ada(h, expect)).id);
    expect.equal(branchOf(expect, loaded.e, quick.id, 'the code step'), 'success', "Ada's step finishes");
    expect.ok(loaded.ms <= usual(alone), `Ada's step finishes in its usual time: ${loaded.ms} ms with Birch's runaways, ${alone} ms alone`);
  },

  'workflows.code.limits.ac12': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code("async function main(inputs) { if (inputs.name === 'Bob') { for (;;) {} } return { result: 'ok' }; }");
    const wf = await live(h, expect, 'Score', manual([step]));
    const alone = (await timed(h, expect, wf.id, (await cast(h, expect, 'Cy')).id)).ms;
    const bobRun = await enrol(h, expect, wf.id, (await bob(h, expect)).id);
    const adaRun = await timed(h, expect, wf.id, (await ada(h, expect)).id);
    expect.equal(branchOf(expect, adaRun.e, step.id, 'the code step'), 'success', "Ada's run is on the success branch");
    expect.ok(adaRun.ms <= usual(alone), `Ada's run finishes in its usual time: ${adaRun.ms} ms beside Bob's loop, ${alone} ms alone`);
    const bobDone = await settle(h, expect, bobRun.id, over, "Bob's run to be stopped");
    expect.equal(branchOf(expect, bobDone, step.id, 'the code step'), 'failure', "Bob's run is stopped at its time limit");
  },
} satisfies Bindings;
