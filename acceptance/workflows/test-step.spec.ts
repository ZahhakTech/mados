// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { BindingFile, Bindings } from '../../tests/src/acceptance/types.ts';
import { fakeOf } from '../_support/fakes-workflows.ts';
import {
  C, KIM, OWNER, USER, VIEW_ONLY, W, ada, call, chain, done, draft, enrolled, forbidden, get, getContact, key, live, manual, refused, rest, trigger, withRole,
  type Step,
} from '../_support/workflows.ts';

const DRAFT = ['workflows.create', 'workflows.get', 'contacts.create', 'contacts.get'] as const;

export const uses: BindingFile['uses'] = {
  'workflows.test.step.ac1': [...DRAFT],
  'workflows.test.step.ac2': [...DRAFT],
  'workflows.test.step.ac3': [...DRAFT],
  'workflows.test.step.ac4': [...DRAFT, 'workflows.publish', 'workflows.enrollments.list'],
  'workflows.test.step.ac5': [...DRAFT, 'ai.generate'],
  'workflows.test.step.ac6': [...DRAFT, 'payments.cards.charge'],
  'workflows.test.step.ac7': ['workflows.create', 'workflows.update', 'workflows.code.run', 'contacts.create'],
};

const formatter = (id: string): Step => ({ id, kind: 'formatter', op: 'date.format', inputs: ['{{record.createdAt}}'], options: { format: 'D MMMM YYYY' }, output: 'pretty' });

export default {
  'workflows.test.step.ac1': async ({ h, expect }) => {
    const step = key('fmt');
    const wf = await draft(h, expect, 'Format dates', manual([formatter(step)]));
    const a = await ada(h, expect);
    const result = await done(expect, rest(h, USER), W.TestStep, { workflowId: wf.id, stepId: step, recordId: a.id }, "testing the formatter on Ada");
    expect.ok(JSON.stringify(result.input).includes(a.createdAt.slice(0, 10)), `the input shows Ada's created date, got ${JSON.stringify(result.input)}`);
    const out = JSON.stringify(result.output);
    expect.ok(/\d{1,2} [A-Z][a-z]+ \d{4}/.test(out), `the output is formatted as day, month name and year, got ${out}`);
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).version, a.version, 'Ada is unchanged');
  },
  'workflows.test.step.ac2': async ({ h, expect }) => {
    const step = key('fmt');
    const wf = await draft(h, expect, 'Format dates', manual([formatter(step)]));
    const a = await ada(h, expect);
    await withRole(h, KIM, VIEW_ONLY, async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.TestStep, { workflowId: wf.id, stepId: step, recordId: a.id }), `testing the step over ${d.surface}`);
    });
    expect.equal((await getContact(expect, rest(h, OWNER), a.id)).version, a.version, 'nothing changes');
  },
  'workflows.test.step.ac3': async ({ h, expect }) => {
    fakeOf(h, 'http').route('refused.hooks.example.com', [{ refuse: true }]);
    const step = key('hook');
    const wf = await draft(h, expect, 'Signup sync', manual([{ id: step, kind: 'webhook', method: 'POST', url: 'https://refused.hooks.example.com/new', body: { email: '{{record.email}}' } }]));
    const a = await ada(h, expect);
    const result = await done(expect, rest(h, USER), W.TestStep, { workflowId: wf.id, stepId: step, recordId: a.id }, 'testing the webhook step');
    expect.ok((result.error ?? '').length > 0, `the test shows the connection error, got ${JSON.stringify(result)}`);
    expect.ok(result.output === null || result.output === undefined, 'and no output');
    expect.equal((await get(h, expect, wf.id)).revision, wf.revision, 'the draft is unchanged');
  },
  'workflows.test.step.ac4': async ({ h, expect }) => {
    const step = key('note');
    const wf = await live(
      h,
      expect,
      'Signup sync',
      chain([trigger(W.TRIGGERS.inboundWebhook, { mapping: { email: 'email' }, keep: ['plan'], mayAddContacts: false, requireSignature: false })], [{ id: step, kind: 'note', body: 'Plan {{trigger.plan}}' }]),
    );
    const url = (await get(h, expect, wf.id)).inboundWebhooks[0]?.url;
    expect.ok(url, 'the trigger has its address');
    const email = `signup-${key('e').toLowerCase()}@example.com`;
    const c = await done(expect, rest(h, OWNER), C.ContactCreate, { firstName: 'Signup', email }, 'a Contact the payload finds');
    const response = await h.fetch(url ?? '', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, plan: 'gold' }) });
    expect.ok(response.status >= 200 && response.status < 300, `the address takes the payload (status ${response.status})`);
    const e = await enrolled(h, expect, wf.id, c.id, 'the payload to enrol the Contact');
    const result = await done(expect, rest(h, USER), W.TestStep, { workflowId: wf.id, stepId: step, eventId: e.startedBy.eventId ?? '', recordId: c.id }, 'testing the next step with that event');
    const input = JSON.stringify(result.input);
    expect.ok(input.includes('plan') && input.includes('gold'), `the step's input shows the payload's fields, got ${input}`);
  },
  'workflows.test.step.ac5': async ({ h, expect }) => {
    fakeOf(h, 'ai').answer([{ text: 'Ada asked about pricing.' }]);
    const step = key('ai');
    const wf = await draft(h, expect, 'Summaries', manual([{ id: step, kind: 'ai', task: 'summarise', source: 'latest-conversation' }]));
    const a = await ada(h, expect);
    const result = await done(expect, rest(h, USER), W.TestStep, { workflowId: wf.id, stepId: step, recordId: a.id }, 'testing the AI step on Ada');
    expect.ok(JSON.stringify(result.output).includes('pricing'), `they see its answer, got ${JSON.stringify(result.output)}`);
    expect.ok(result.cost !== null && result.cost.amountMicros > 0, `and the cost the test took from the Wallet, got ${JSON.stringify(result.cost)}`);
  },
  'workflows.test.step.ac6': async ({ h, expect }) => {
    const step = key('charge');
    const wf = await draft(
      h,
      expect,
      'Charge test',
      manual([{ id: step, kind: 'charge', amount: { amountMicros: 50_000_000, currency: 'USD' }, branches: [{ id: 'paid', next: null }, { id: 'failed', next: null }, { id: 'unknown', next: null }] }]),
    );
    const a = await ada(h, expect);
    const before = h.fakes.payments.sent.length;
    refused(expect, await call(rest(h, USER), W.TestStep, { workflowId: wf.id, stepId: step, recordId: a.id }), 'invalid_input', 'testing the charge step without confirming', 'confirm');
    expect.equal(h.fakes.payments.sent.length, before, 'nothing is charged when they decline');
  },
  'workflows.test.step.ac7': async ({ h, expect }) => {
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const step = key('code');
    const made = await draft(h, expect, 'Score', manual([{ id: key('w'), kind: 'wait', for: { amount: 1, unit: 'seconds' } }]), { d: assistant });
    const code: Step = { id: step, kind: 'code', language: 'javascript', source: 'export function main(inputs) { return { doubled: Number(inputs.n) * 2 }; }', inputs: { n: '21' } };
    await done(expect, assistant, W.WorkflowUpdate, { id: made.id, definition: manual([code]) }, 'the assistant writes a code step');
    const a = await ada(h, expect);
    const result = await done(expect, assistant, W.TestStep, { workflowId: made.id, stepId: step, recordId: a.id }, 'it tests the code step on Ada');
    expect.ok(JSON.stringify(result.input).includes('21'), 'it sees the input');
    expect.equal((result.output as { doubled?: unknown } | null)?.doubled, 42, 'and the output, without approval');
  },
} satisfies Bindings;
