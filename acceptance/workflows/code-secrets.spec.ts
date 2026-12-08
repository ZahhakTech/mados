// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import type { Outcome } from '../../tests/src/drivers.ts';
import { CODE_TOOLS, code, credential, everything, host, logText, marker, runCode } from '../_support/code-runtime.ts';
import { fakeOf } from '../_support/fakes-workflows.ts';
import { fund } from '../_support/phone.ts';
import {
  ADMIN, BIRCH_ADMIN, MISSING, W, ada, branchOf, call, done, draft, key, live, manual, outputOf, rest, stepLog, type Step,
} from '../_support/workflows.ts';
import { notesOn } from './helpers-actions-b.ts';
import { refusedPublish, viewOnlyAdds } from './helpers-logic.ts';

const MASK = '•••';

async function sheetToken(h: Harness, expect: Expect): Promise<{ id: string; token: string }> {
  const token = marker('sheet-secret');
  const stored = await credential(h, expect, 'Sheet token', token);
  return { id: stored.id, token };
}

function hidden(expect: Expect, value: unknown, token: string, what: string): void {
  expect.ok(!everything(value).includes(token), `${what}: the token never appears, got ${everything(value).slice(0, 500)}`);
}

function shapeOf(outcome: Outcome, ids: readonly string[]): unknown {
  if (outcome.ok) return { ok: true };
  const scrub = (text: string) => ids.reduce((t, id) => t.split(id).join('<id>'), text);
  return { code: outcome.error.code, message: scrub(outcome.error.message), fields: (outcome.error.fields ?? []).map((f) => scrub(JSON.stringify(f))) };
}

export const uses: BindingFile['uses'] = {
  'workflows.code.secrets.ac1': [...CODE_TOOLS],
  'workflows.code.secrets.ac2': ['workflows.create', 'workflows.get'],
  'workflows.code.secrets.ac3': [...CODE_TOOLS],
  'workflows.code.secrets.ac4': [...CODE_TOOLS, 'records.timeline.list'],
  'workflows.code.secrets.ac5': ['workflows.create', 'workflows.get', 'workflows.publish'],
  'workflows.code.secrets.ac6': ['workflows.create', 'workflows.get', 'workflows.publish'],
  'workflows.code.secrets.ac7': [...CODE_TOOLS],
  'workflows.code.secrets.ac8': ['workflows.create', 'workflows.get', 'workflows.test.step', 'contacts.create', 'wallet.topups.create'],
  'workflows.code.secrets.ac9': ['workflows.create', 'workflows.get', 'workflows.publish', 'workflows.export'],
};

export const pending: BindingFile['pending'] = {};

export default {
  'workflows.code.secrets.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    const { id, token } = await sheetToken(h, expect);
    const http = fakeOf(h, 'http');
    const api = host('api');
    http.route(api, [{ status: 200, body: { ok: true } }]);
    const mark = http.requests.length;
    const step = code(
      `async function main(inputs, tools, secrets) {
  console.log('using ' + secrets.sheet);
  const r = await fetch('https://${api}/rows', { method: 'POST', headers: { authorization: 'Bearer ' + secrets.sheet }, body: '{}' });
  return { status: r.status };
}`,
      { allowHosts: [api], secrets: { sheet: id } },
    );
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'success', `the code step succeeds, got ${logText(e, step.id)}`);
    const sent = http.requests.slice(mark).filter((r) => new URL(r.url).host === api);
    expect.equal(sent.length, 1, `one request reached ${api}`);
    const auth = Object.entries(sent[0]?.headers ?? {}).find(([name]) => name.toLowerCase() === 'authorization')?.[1];
    expect.equal(auth, `Bearer ${token}`, 'the request carries the token');
    hidden(expect, e, token, "Ada's Enrollment and its log");
    const printed = stepLog(expect, e, step.id, 'the code step').printed ?? [];
    expect.ok(printed.some((line) => line.includes(`using ${MASK}`)), `the printed line shows ${MASK} in its place, got ${JSON.stringify(printed)}`);
  },

  'workflows.code.secrets.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    const { id } = await sheetToken(h, expect);
    await viewOnlyAdds(h, expect, 'Score', code('async function main(inputs, tools, secrets) { return { ok: Boolean(secrets.sheet) }; }', { secrets: { sheet: id } }));
  },

  'workflows.code.secrets.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const { id, token } = await sheetToken(h, expect);
    const step = code("async function main(inputs, tools, secrets) { throw new Error('the key ' + secrets.sheet + ' was turned down'); }", { secrets: { sheet: id } });
    const { e } = await runCode(h, expect, step);
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'Ada takes the failure branch');
    hidden(expect, e, token, 'the error in her log');
    expect.ok(logText(e, step.id).includes(`the key ${MASK} was turned down`), `the error shows ${MASK} in place of the token, got ${logText(e, step.id)}`);
  },

  'workflows.code.secrets.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const { id, token } = await sheetToken(h, expect);
    const codeId = key('code');
    const noteId = key('note');
    const step = code('async function main(inputs, tools, secrets) { return { echo: secrets.sheet }; }', { secrets: { sheet: id }, branches: [{ id: 'success', next: noteId }, { id: 'failure', next: null }] }, codeId);
    const noteStep: Step = { id: noteId, kind: 'note', body: `Echo {{steps.${codeId}.echo}}` };
    const a = await ada(h, expect);
    const { e } = await runCode(h, expect, step, { recordId: a.id, then: [noteStep] });
    expect.equal(outputOf(expect, e, codeId, 'the code step')['echo'], MASK, `the output holds ${MASK}`);
    hidden(expect, e, token, "Ada's Enrollment");
    const notes = await notesOn(h, expect, a.id);
    hidden(expect, notes, token, "Ada's notes");
    expect.ok(notes.some((n) => n.summary.includes(`Echo ${MASK}`)), `the note holds ${MASK}, got ${JSON.stringify(notes.map((n) => n.summary))}`);
  },

  'workflows.code.secrets.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code('async function main(inputs, tools, secrets) { return { ok: Boolean(secrets.sheet) }; }', { secrets: { sheet: MISSING } });
    const wf = await draft(h, expect, 'Score', manual([step]));
    await refusedPublish(h, expect, wf, step.id, 'publishing a code step that names a credential that does not exist');
  },

  'workflows.code.secrets.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const birch = await credential(h, expect, 'Birch token', marker('birch-secret'), BIRCH_ADMIN, 'Birch');
    const stepId = key('code');
    const source = 'async function main(inputs, tools, secrets) { return { ok: Boolean(secrets.sheet) }; }';
    const naming = await draft(h, expect, 'Score', manual([code(source, { secrets: { sheet: birch.id } }, stepId)]));
    const missing = await draft(h, expect, 'Score', manual([code(source, { secrets: { sheet: MISSING } }, stepId)]));
    await refusedPublish(h, expect, naming, stepId, "publishing an Acme code step that names Birch's credential");
    const theirs = await call(rest(h, 'Sam'), W.WorkflowPublish, { id: naming.id });
    const none = await call(rest(h, 'Sam'), W.WorkflowPublish, { id: missing.id });
    expect.equal(shapeOf(theirs, [birch.id, naming.id]), shapeOf(none, [MISSING, missing.id]), 'refused exactly as for a credential that does not exist');
  },

  'workflows.code.secrets.ac7': async ({ h, expect }) => {
    await fund(h, expect);
    const step = code(`async function main() {
  const out = {};
  try { out.deno = JSON.stringify(Deno.env.toObject()); } catch (e) { out.deno = 'refused'; }
  try { out.node = JSON.stringify(globalThis.process ? globalThis.process.env : {}); } catch (e) { out.node = 'refused'; }
  try { out.proc = await Deno.readTextFile('/proc/self/environ'); } catch (e) { out.proc = 'refused'; }
  return out;
}`);
    const { e } = await runCode(h, expect, step);
    const out = outputOf(expect, e, step.id, 'the code step');
    for (const where of ['deno', 'node', 'proc']) {
      const value = String(out[where] ?? 'refused');
      expect.ok(value === 'refused' || value === '{}' || value === '', `reading the environment (${where}) is refused or gives nothing, got ${value.slice(0, 300)}`);
    }
  },

  'workflows.code.secrets.ac8': async ({ h, expect }) => {
    await fund(h, expect);
    await fund(h, expect);
    const { id, token } = await sheetToken(h, expect);
    const step = code("async function main(inputs, tools, secrets) { console.log('token ' + secrets.sheet); return { done: true }; }", { secrets: { sheet: id } });
    const wf = await draft(h, expect, 'Score', manual([step]));
    const a = await ada(h, expect);
    const tested = await done(expect, rest(h, 'Sam'), W.TestStep, { workflowId: wf.id, stepId: step.id, recordId: a.id }, 'testing the code step on Ada');
    hidden(expect, tested, token, 'the test result');
    expect.ok((tested.printed ?? []).some((line) => line.includes(`token ${MASK}`)), `the test result shows ${MASK} in place of the token, got ${JSON.stringify(tested)}`);
  },

  'workflows.code.secrets.ac9': async ({ h, expect }) => {
    await fund(h, expect);
    const { id, token } = await sheetToken(h, expect);
    const wf = await live(h, expect, 'Score', manual([code('async function main(inputs, tools, secrets) { return { ok: Boolean(secrets.sheet) }; }', { secrets: { sheet: id } })]));
    const exported = await done(expect, rest(h, ADMIN), W.Export, { id: wf.id }, 'the Admin exports the workflow');
    expect.ok(exported.file.includes(id) || exported.file.includes('Sheet token'), 'the file names the credential');
    hidden(expect, exported, token, 'the exported file');
  },
} satisfies Bindings;
