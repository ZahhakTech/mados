// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { code, logText } from '../_support/code-runtime.ts';
import { fakeOf } from '../_support/fakes-workflows.ts';
import { attention } from '../_support/money.ts';
import { fund } from '../_support/phone.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  ADMIN, HIDES_BUDGET, RUN_TOOLS, USER, W, ada, branchOf, cast, done, draft, enrol, key, live, manual, outputOf, rest, run, settle, withRole,
} from '../_support/workflows.ts';
import { numberFields, tagsOf } from './helpers-logic.ts';

const FIELDS = ['custom-fields.list', 'custom-fields.create'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.code-step.ac1': [...RUN_TOOLS, ...FIELDS, 'contacts.create', 'contacts.get'],
  'workflows.code-step.ac2': [...RUN_TOOLS, ...FIELDS, 'contacts.create', 'contacts.get'],
  'workflows.code-step.ac3': [...RUN_TOOLS, 'contacts.create'],
  'workflows.code-step.ac4': [...RUN_TOOLS, 'contacts.create'],
  'workflows.code-step.ac5': [...RUN_TOOLS, 'contacts.create'],
  'workflows.code-step.ac6': [...RUN_TOOLS, 'contacts.create', 'contacts.get'],
  'workflows.code-step.ac7': [...RUN_TOOLS, 'contacts.create', 'needs-attention.list'],
  'workflows.code-step.ac8': ['workflows.create', 'workflows.get', 'workflows.test.step', 'contacts.create', 'wallet.topups.create'],
};

export default {
  'workflows.code-step.ac7': async ({ h, expect }) => {
    await fund(h, expect);
    const a = await ada(h, expect);
    const host = `ran-${key('h')}.example.com`;
    const http = fakeOf(h, 'http');
    http.route(host, [{ status: 200, body: { ok: true } }]);
    const step = code(`async function main() { const r = await fetch('https://${host}/ran'); return { status: r.status }; }`, { allowHosts: [host] });
    const wf = await live(h, expect, 'Score', manual([step]));
    await withEmptyWallet(h, async () => {
      const started = await enrol(h, expect, wf.id, a.id, { who: ADMIN });
      const e = await settle(h, expect, started.id, (x) => x.status !== 'active' || x.waitingOn !== null, 'Ada at the code step', ADMIN);
      expect.equal(http.requests.filter((r) => new URL(r.url).host === host).length, 0, "the code does not run while Acme's Wallet cannot cover it");
      expect.ok(e.status === 'active' && e.currentStepId === step.id && e.waitingOn !== null, `Ada waits at the step, got ${JSON.stringify({ status: e.status, at: e.currentStepId, waitingOn: e.waitingOn })}`);
      const items = await attention(h, ADMIN, 'Acme');
      expect.ok(/wallet/.test(items) && /top.?up/.test(items), `Needs attention asks for a top-up, got ${items.slice(0, 400)}`);
    });
  },

  'workflows.code-step.ac1': async ({ h, expect }) => {
    await fund(h, expect);
    await numberFields(h, expect);
    const a = await ada(h, expect, { fields: { budget: 5000 } });
    const id = key('code');
    const step = code('async function main(inputs) { return { score: Number(inputs.budget) / 100 }; }', { branches: [{ id: 'success', next: 'tagScore' }, { id: 'failure', next: null }] }, id);
    const wf = await live(h, expect, 'Score', manual([step, { id: 'tagScore', kind: 'tags', action: 'add', tags: [`score-{{steps.${id}.score}}`], next: null }]));
    const e = await run(h, expect, wf.id, a.id);
    expect.equal(Number(outputOf(expect, e, id, 'the code step')['score']), 50, "the output 'score' is 50");
    expect.ok((await tagsOf(h, expect, a.id)).includes('score-50'), 'a later step used the score');
  },

  'workflows.code-step.ac2': async ({ h, expect }) => {
    await fund(h, expect);
    await numberFields(h, expect);
    const a = await ada(h, expect, { fields: { budget: 5000 } });
    const step = code("async function main(inputs, tools) { const c = await tools.call('contacts.get', { id: inputs.contactId }); return { budget: c.fields.budget }; }");
    await withRole(h, USER, HIDES_BUDGET, async () => {
      const wf = await live(h, expect, 'Score', manual([step]));
      const started = await enrol(h, expect, wf.id, a.id, { who: ADMIN });
      const e = await settle(h, expect, started.id, (x) => x.status !== 'active', 'Ada passing the code step', ADMIN);
      expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'Ada takes the failure branch');
      expect.ok(/permission|forbidden|hidden|right/.test(logText(e, step.id)), `the tool call is refused with the permission reason, got ${logText(e, step.id)}`);
    });
  },

  'workflows.code-step.ac3': async ({ h, expect }) => {
    await fund(h, expect);
    const a = await ada(h, expect);
    const step = code('async function main() { for (;;) {} }');
    const wf = await live(h, expect, 'Score', manual([step]));
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status !== 'active');
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'Ada takes the failure branch');
    expect.ok(/time/.test(logText(e, step.id)), `the time limit is the reason in her log, got ${logText(e, step.id)}`);
  },

  'workflows.code-step.ac4': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    http.route('api.example.com', [{ status: 200, body: { ok: true } }]);
    http.route('other.example.org', [{ status: 200, body: { ok: true } }]);
    const mark = http.requests.length;
    const a = await ada(h, expect);
    const step = code("async function main() { const r = await fetch('https://other.example.org/data'); return { status: r.status }; }", { allowHosts: ['api.example.com'] });
    const wf = await live(h, expect, 'Score', manual([step]));
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status !== 'active');
    expect.ok(logText(e, step.id).includes('other.example.org'), `the refused call is in Ada's log, got ${logText(e, step.id)}`);
    expect.equal(http.requests.slice(mark).filter((r) => r.url.includes('other.example.org')).length, 0, 'nothing reached other.example.org');
  },

  'workflows.code-step.ac5': async ({ h, expect }) => {
    await fund(h, expect);
    const http = fakeOf(h, 'http');
    http.resolve('internal.example.com', '10.0.0.5');
    http.route('internal.example.com', [{ status: 200, body: {} }]);
    const mark = http.requests.length;
    const a = await ada(h, expect);
    const step = code("async function main() { const r = await fetch('https://internal.example.com/x'); return { status: r.status }; }", { allowHosts: ['internal.example.com'] });
    const wf = await live(h, expect, 'Score', manual([step]));
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status !== 'active');
    expect.equal(branchOf(expect, e, step.id, 'the code step'), 'failure', 'the call is refused');
    expect.equal(http.requests.slice(mark).filter((r) => r.url.includes('internal.example.com')).length, 0, 'the call is refused before anything is sent');
  },

  'workflows.code-step.ac6': async ({ h, expect }) => {
    await fund(h, expect);
    const z = await cast(h, expect, 'Zygmunt');
    const a = await ada(h, expect);
    const id = key('code');
    const step = code(
      `async function main(inputs, tools) { try { await tools.call('contacts.get', { id: '${z.id}' }); return { found: 'yes' }; } catch (e) { return { found: String(e && (e.code || e.message)) }; } }`,
      {},
      id,
    );
    const wf = await live(h, expect, 'Score', manual([step]));
    const e = await run(h, expect, wf.id, a.id, {}, (x) => x.status !== 'active');
    expect.ok(logText(e, id).includes('not_found') || logText(e, id).includes('not found'), `not found, exactly as for a Contact that does not exist, got ${logText(e, id)}`);
    expect.equal((await done(expect, rest(h, 'Owner of Harbor', 'Birch'), W.EnrollmentList, { recordId: z.id }, "listing Zygmunt's Enrollments")).enrollments.length, 0, 'nothing about Zygmunt is touched');
  },

  'workflows.code-step.ac8': async ({ h, expect }) => {
    await fund(h, expect);
    await fund(h, expect);
    const a = await ada(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const wf = await draft(h, expect, 'Score', manual([]), { d: assistant });
    const step = code('async function main(inputs) { return { name: String(inputs.contactId).length }; }');
    await done(expect, assistant, W.WorkflowUpdate, { id: wf.id, patch: { steps: [step] } }, 'the assistant writes a code step, with no approval');
    const tested = await done(expect, assistant, W.TestStep, { workflowId: wf.id, stepId: step.id, recordId: a.id }, 'the assistant tests the code step on Ada, with no approval');
    expect.equal(tested.error, null, 'the test runs');
    expect.ok(tested.input !== undefined && tested.output !== undefined, 'it sees the input and output');
  },
} satisfies Bindings;
