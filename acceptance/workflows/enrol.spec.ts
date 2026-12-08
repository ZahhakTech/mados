// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import {
  KIM, USER, W, addTag, enrolled, workflowEntries, ada, bob, call, cast, done, draft, enrollmentsOf, entries, forbidden, lacking, live, manual, mentions, publish, refused,
  rest, save, sms, userId, wait, withRole, type Workflow,
} from '../_support/workflows.ts';
import { SENDER_TOOLS, sender } from './helpers-run.ts';
import { scopedKey } from '../_support/platform.ts';
import { AGENT_TURN_TOOLS, agentTries } from '../records/principals.ts';
import { poll } from '../_support/steps.ts';

const quoteFollowUp = (h: Harness, expect: Expect) => live(h, expect, 'Quote follow-up', manual([addTag('quote-follow-up')]));
const ENROLLER = (workflowId: string) => ({ tools: ['conversations.send', 'workflows.enrol'], workflowIds: [workflowId] });
const AGENT_ENROL_TOOLS = [...AGENT_TURN_TOOLS, 'workflows.create', 'workflows.update', 'workflows.publish', 'workflows.enrol', 'workflows.enrollments.list', 'contacts.create'];

async function welcomeAtV2(h: Harness, expect: Expect): Promise<Workflow> {
  const made = await draft(h, expect, 'Welcome series', manual([wait(10, 'minutes', 'w1')]));
  await publish(h, expect, made.id);
  await save(h, expect, made.id, manual([wait(20, 'minutes', 'w2')]));
  const v2 = (await publish(h, expect, made.id)).workflow;
  expect.equal(v2.liveVersion, 2, 'the workflow is live at version 2');
  return v2;
}

export const uses: BindingFile['uses'] = {
  'workflows.enrol.ac5': AGENT_ENROL_TOOLS,
  'workflows.enrol.ac6': AGENT_ENROL_TOOLS,
  'workflows.enrol.ac7': AGENT_ENROL_TOOLS,
  'workflows.enrol.ac1': ['workflows.create', 'workflows.update', 'workflows.publish', 'contacts.create'],
  'workflows.enrol.ac2': ['workflows.create', 'workflows.publish', 'contacts.create'],
  'workflows.enrol.ac3': ['workflows.create', 'contacts.create'],
  'workflows.enrol.ac4': ['workflows.create', 'workflows.publish', 'contacts.create'],
  'workflows.enrol.ac9': ['workflows.create', 'workflows.publish', 'contacts.create', ...SENDER_TOOLS],
  'workflows.enrol.ac10': ['workflows.create', 'workflows.publish', 'contacts.create'],
  'workflows.enrol.ac8': ['workflows.create', 'workflows.update', 'workflows.publish', 'contacts.create', 'keys.create'],
};


export default {
  'workflows.enrol.ac8': async ({ h, expect }) => {
    const wf = await welcomeAtV2(h, expect);
    const a = await ada(h, expect);
    const app = await scopedKey(h, expect, { workflows: ['view', 'edit'], contacts: ['view'] });
    const result = await done(expect, app.driver, W.Enrol, { workflowId: wf.id, recordIds: [a.id] }, 'the App enrolling Ada over REST');
    expect.equal(result.enrolled, [a.id], 'Ada is enrolled');
    const e = await done(expect, rest(h, USER), W.EnrollmentGet, { id: result.enrollments[0]?.id ?? '' }, 'reading her Enrollment');
    expect.equal({ kind: e.startedBy.kind, principal: e.startedBy.principal }, { kind: 'app', principal: { kind: 'app', id: app.key.id } }, 'the Enrollment says the App started it');
    const logged = (await entries(h, [a.id, e.id])).filter((entry) => entry.action === W.Enrol.name);
    expect.equal(logged.map((entry) => ({ kind: entry.principalKind, id: entry.principalId })), [{ kind: 'app', id: app.key.id }], 'the Activity log names the App');
  },
  'workflows.enrol.ac1': async ({ h, expect }) => {
    const wf = await welcomeAtV2(h, expect);
    const a = await ada(h, expect);
    const result = await done(expect, rest(h, USER), W.Enrol, { workflowId: wf.id, recordIds: [a.id] }, 'Sam adds Ada by hand');
    expect.equal(result.enrolled, [a.id], 'Ada is enrolled');
    const e = await done(expect, rest(h, USER), W.EnrollmentGet, { id: result.enrollments[0]?.id ?? '' }, 'reading her Enrollment');
    expect.equal(e.version, 2, 'the Enrollment is on version 2');
    expect.equal({ kind: e.startedBy.kind, principal: e.startedBy.principal }, { kind: 'user', principal: { kind: 'user', id: userId(h, USER) } }, 'it says the User started it');
    const logged = (await entries(h, [a.id, e.id])).filter((entry) => entry.action === W.Enrol.name);
    expect.equal(logged.length, 1, 'one Activity log entry records the enrolment');
    expect.equal({ kind: logged[0]?.principalKind, id: logged[0]?.principalId }, { kind: 'user', id: userId(h, USER) }, 'it names the User');
  },
  'workflows.enrol.ac2': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const a = await ada(h, expect);
    await withRole(h, KIM, lacking('workflows', ['edit']), async () => {
      for (const d of h.as(KIM, { subAccount: 'Acme' }).drivers) forbidden(expect, await call(d, W.Enrol, { workflowId: wf.id, recordIds: [a.id] }), `adding Ada over ${d.surface}`);
    });
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 0, 'Ada is not enrolled');
  },
  'workflows.enrol.ac3': async ({ h, expect }) => {
    const wf = await draft(h, expect, 'Quote follow-up', manual([wait(10, 'minutes')]));
    const a = await ada(h, expect);
    const message = refused(expect, await call(rest(h, USER), W.Enrol, { workflowId: wf.id, recordIds: [a.id] }), 'invalid_input', 'adding Ada to a draft', 'workflowId');
    mentions(expect, message, ['not published'], 'the error says the workflow is not published');
  },
  'workflows.enrol.ac4': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const b = await bob(h, expect);
    await withRole(h, KIM, 'assigned', async () => {
      expect.refused(await call(rest(h, KIM), W.Enrol, { workflowId: wf.id, recordIds: [b.id] }), 'not_found', 'Kim, who does not own Bob, adds Bob');
    });
    expect.equal((await enrollmentsOf(h, expect, wf.id, b.id)).length, 0, 'Bob is not enrolled');
  },
  'workflows.enrol.ac9': async ({ h, expect }) => {
    const from = await sender(h, expect);
    const wf = await live(h, expect, 'Welcome series', manual([sms('Welcome to Acme', from)]));
    const a = await ada(h, expect);
    const assistant = h.assistant(USER, { subAccount: 'Acme' }).driver('mcp');
    const result = await done(expect, assistant, W.Enrol, { workflowId: wf.id, recordIds: [a.id] }, 'the assistant enrols Ada');
    expect.equal(result.enrolled, [a.id], 'Ada is enrolled without approval: one send is not a sensitive action');
    expect.equal((await enrollmentsOf(h, expect, wf.id, a.id)).length, 1, 'she has one Enrollment');
  },
  'workflows.enrol.ac10': async ({ h, expect }) => {
    const wf = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes')]));
    const z = await cast(h, expect, 'Zygmunt');
    expect.refused(await call(rest(h, USER), W.Enrol, { workflowId: wf.id, recordIds: [z.id] }), 'not_found', 'Sam enrols Zygmunt of Birch by his id');
  },
  'workflows.enrol.ac5': async ({ h, expect }) => {
    const wf = await quoteFollowUp(h, expect);
    const a = await ada(h, expect);
    const { agentId, outcome } = await agentTries(h, expect, ENROLLER(wf.id), a, 'Can I get a quote?', 'workflows.enrol', { workflowId: wf.id, recordIds: [a.id] }, 'Ada asks for a quote in the chat');
    expect.equal(outcome, 'done', "the agent's enrolment goes through");
    const enrollment = await enrolled(h, expect, wf.id, a.id, "Ada enrolled in 'Quote follow-up'");
    expect.equal({ kind: enrollment.startedBy.kind, id: enrollment.startedBy.principal?.id }, { kind: 'live-ai-agent', id: agentId }, 'the Activity log names the Live AI agent as who enrolled her');
    const steps = await poll(async () => {
      const made = await workflowEntries(h, a.id, wf.id);
      return made.length ? made : null;
    }, "the workflow's step on Ada");
    expect.ok(steps.every((e) => e.principalKind === 'workflow' && e.principalId === wf.id), 'the Enrollment acts as the workflow principal');
  },
  'workflows.enrol.ac6': async ({ h, expect }) => {
    const wf = await quoteFollowUp(h, expect);
    const welcome = await live(h, expect, 'Welcome series', manual([wait(10, 'minutes', 'w1')]));
    const a = await ada(h, expect);
    const { outcome } = await agentTries(h, expect, ENROLLER(wf.id), a, 'Sign me up for your welcome emails.', 'workflows.enrol', { workflowId: welcome.id, recordIds: [a.id] }, "it tries to enrol Ada in 'Welcome series'");
    expect.equal(outcome, 'refused', "enrolling in 'Welcome series', which its author did not pick, is refused");
    expect.equal((await enrollmentsOf(h, expect, welcome.id, a.id)).length, 0, 'Ada is not enrolled');
  },
  'workflows.enrol.ac7': async ({ h, expect }) => {
    const wf = await quoteFollowUp(h, expect);
    const a = await ada(h, expect);
    const b = await bob(h, expect);
    const { outcome } = await agentTries(h, expect, ENROLLER(wf.id), a, 'Please also get my neighbour Bob a quote.', 'workflows.enrol', { workflowId: wf.id, recordIds: [b.id] }, 'it tries to enrol Bob');
    expect.equal(outcome, 'refused', 'enrolling Bob, whom it is not talking to, is refused');
    expect.equal((await enrollmentsOf(h, expect, wf.id, b.id)).length, 0, 'Bob is not enrolled');
  },
} satisfies Bindings;
