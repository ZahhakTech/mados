// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { FORMAT } from '@mados/workflows';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Driver, Harness, Outcome } from '../src/index.ts';
import { asRole, bootRecords, ok, rest, tagNamesOf, OWNER } from './attack-records.ts';
import { connectNumber, phone } from './attack-conversations.ts';
import { buy, callsFor, established, fresh, ring, topUp } from './attack-phone.ts';

let h: Harness;
beforeAll(async () => {
  h = await bootRecords({ engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const ADMIN = 'Acme Admin';
const say = (outcome: Outcome) => (outcome.ok ? 'ok' : outcome.error.code);


async function agentPublished(assistant: Driver, tag: string): Promise<string> {
  const definition = { format: FORMAT, triggers: [], steps: [{ id: 'tag', kind: 'tags', action: 'add', tags: [tag], next: null }], settings: {} };
  const made = ok<{ id: string }>(await assistant.call('workflows.create', { name: `Agent's ${tag}`, type: 'marketing', from: definition }), 'the assistant drafts it');
  const asked = await assistant.call('workflows.publish', { id: made.id });
  if (asked.ok) return made.id;
  const approvalId = asked.error.approval?.id ?? '';
  expect(say(asked), 'the publish waits for a person').toBe('approval_required');
  ok(await rest(h, ADMIN).call('approvals.decide', { id: approvalId, decision: 'approve' }), 'the Admin approves the publish');
  ok(await assistant.call('workflows.publish', { id: made.id }, { approvalId }), 'the approved publish');
  return made.id;
}

type Enrollment = { status: string; waitingOn: unknown; log: { stepId: string | null; outcome: string; reason: string | null }[] };

async function enrollmentOf(id: string): Promise<Enrollment> {
  return ok<Enrollment>(await rest(h, ADMIN).call('workflows.enrollments.get', { id }), 'reading the Enrollment');
}

async function enrolOnly(workflowId: string, contactId: string): Promise<string> {
  return ok<{ enrollments: { id: string }[] }>(await rest(h, ADMIN).call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'the Admin enrols the Contact').enrollments[0]?.id ?? '';
}

async function settled(id: string): Promise<string> {
  const until = Date.now() + 30_000;
  for (;;) {
    const { rows } = await h.pools.admin.query<{ detail: string | null }>('SELECT detail::text FROM engine.history WHERE enrollment_id = $1 AND step IS NOT NULL ORDER BY seq', [id]);
    if (rows.length > 0) return rows.map((r) => r.detail ?? '').join(' ');
    if (Date.now() > until) throw new Error('the engine never ran the step');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function enrolByAdmin(workflowId: string, contactId: string): Promise<Enrollment> {
  const out = ok<{ enrollments: { id: string }[] }>(await rest(h, ADMIN).call('workflows.enrol', { workflowId, recordIds: [contactId] }), 'the Admin enrols the Contact');
  const id = out.enrollments[0]?.id ?? '';
  const until = Date.now() + 60_000;
  for (;;) {
    const e = await enrollmentOf(id);
    if (e.status !== 'active' || e.waitingOn !== null) return e;
    if (Date.now() > until) throw new Error(`the Enrollment never rested: ${JSON.stringify(e)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function contact(): Promise<string> {
  return ok<{ id: string }>(await rest(h, OWNER, 'Acme').call('contacts.create', { firstName: 'Granted', email: `granted-${newId()}@example.com`, phone: phone() }), 'a Contact').id;
}

describe("a workflow an agent published keeps the agent's Grant, whoever enrols", () => {
  it("a step the Grant's tools leave out does not run, though a person enrols the Contact", async () => {
    const session = h.assistant('Sam', { subAccount: 'Acme', tools: ['workflows.create', 'workflows.publish'] });
    const tag = `grant-tools-${newId().slice(-6)}`;
    const workflowId = await agentPublished(session.driver('mcp'), tag);
    const ada = await contact();
    const run = await enrolByAdmin(workflowId, ada);
    expect(await tagNamesOf(h, ada), `the step: ${JSON.stringify(run.log)}`).not.toContain(tag);
  });

  it('once the Grant is revoked, its steps stop: a person enrolling a Contact adds no tag', async () => {
    const session = h.assistant('Sam', { subAccount: 'Acme' });
    const tag = `grant-revoked-${newId().slice(-6)}`;
    const workflowId = await agentPublished(session.driver('mcp'), tag);
    const first = await contact();
    await enrolByAdmin(workflowId, first);
    expect(await tagNamesOf(h, first), 'while the Grant stands').toContain(tag);
    h.grants.update(session.grant.id, { revoked: true });
    const second = await contact();
    const id = await enrolOnly(workflowId, second);
    const refused = await settled(id);
    expect({ refused: /revoked/.test(refused), tags: await tagNamesOf(h, second) }).toEqual({ refused: true, tags: [] });
  });

  it('regression: a step refused because its Grant was revoked leaves the Enrollment active on that step for good, its log saying nothing', async () => {
    const session = h.assistant('Sam', { subAccount: 'Acme' });
    const workflowId = await agentPublished(session.driver('mcp'), `grant-told-${newId().slice(-6)}`);
    h.grants.update(session.grant.id, { revoked: true });
    const id = await enrolOnly(workflowId, await contact());
    await settled(id);
    const until = Date.now() + 20_000;
    let e = await enrollmentOf(id);
    while (!e.log.some((l) => /revoked/.test(l.reason ?? '')) && Date.now() < until) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      e = await enrollmentOf(id);
    }
    expect(e.log.some((l) => /revoked/.test(l.reason ?? '')), `the Enrollment says why: ${JSON.stringify(e)}`).toBe(true);
  });
});

describe('what a tool includes is checked as that tool, so its caller must not choose the included input', () => {
  it("regression: consent.record sends the wording its caller gives through the conversations.send it includes: Kim, who may not send, texts a Contact an offer", async () => {
    await connectNumber(h, 'Acme');
    const ada = await contact();
    const body = `50% off everything today at spam.example ${newId().slice(-6)}`;
    await asRole(h, 'Kim', { rights: { contacts: ['view', 'edit'] } }, async () => {
      expect(say(await rest(h, 'Kim').call('conversations.send', { contactId: ada, channel: 'sms', body })), 'Kim through conversations.send').not.toBe('ok');
      await rest(h, 'Kim').call('consent.record', { contactId: ada, channel: 'sms', purpose: 'marketing', source: 'web-form', wording: body, doubleOptIn: true });
    });
    await h.clock.advance(2_000);
    const { rows } = await h.pools.admin.query('SELECT 1 FROM messages WHERE contact_id = $1 AND starts_with(body, $2)', [ada, body]);
    expect(rows.length, 'the text Kim chose, sent to the Contact').toBe(0);
  });
});

describe("a Grant's tools are its limit: what a tool includes is read only inside that tool", () => {
  it("regression: a Grant that names conversations.send alone reads Contacts directly: contacts.get, which the send includes, answers the agent's own call", async () => {
    const ada = await contact();
    const sender = h.assistant('Sam', { subAccount: 'Acme', tools: ['conversations.send'] }).driver('mcp');
    const other = h.assistant('Sam', { subAccount: 'Acme', tools: ['workflows.list'] }).driver('mcp');
    expect({
      'contacts.get on send alone': say(await sender.call('contacts.get', { id: ada })),
      'send-limits.get on send alone': say(await sender.call('send-limits.get', {})),
      'contacts.get on workflows.list': say(await other.call('contacts.get', { id: ada })),
    }).toEqual({ 'contacts.get on send alone': 'forbidden', 'send-limits.get on send alone': 'forbidden', 'contacts.get on workflows.list': 'forbidden' });
  });
});

describe('a tool that runs only inside certain tools (nestedIn) is found nowhere else', () => {
  it('regression: a workflow tool step runs a nested-only tool (calls.fallback) on a call its run did not start, which its caller reaches nowhere else', async () => {
    await topUp(await established(h));
    const bought = await buy(h);
    const rung = await ring(h, fresh(), bought.number);
    await h.fakes.voice.hangup(rung.carrierId);
    const call = (await callsFor(h, rung.carrierId))[0];
    if (!call) throw new Error('the call was not kept');
    const owner = rest(h, OWNER, 'Acme');
    expect(say(await owner.call('calls.fallback', { id: call.id })), 'the Owner calling calls.fallback directly').toBe('not_found');
    const definition = { format: FORMAT, triggers: [], steps: [{ id: 'fallback', kind: 'tool', tool: 'calls.fallback', input: { id: call.id }, next: null }], settings: {} };
    const made = ok<{ id: string }>(await owner.call('workflows.create', { name: `Fallback ${newId().slice(-6)}`, type: 'marketing', from: definition }), 'the Owner drafts the workflow');
    if (!(await owner.call('workflows.publish', { id: made.id })).ok) return;
    const e = await enrolByAdmin(made.id, await contact());
    expect(e.log.find((l) => l.stepId === 'fallback')?.outcome, "the tool step's outcome").not.toBe('done');
  });
});
