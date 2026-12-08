// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId } from '@mados/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { acceptanceTemplate } from '../src/acceptance/index.ts';
import { attackCheck } from '../src/acceptance/attacks.ts';
import type { ModelAnswer } from '../src/fakes-ai.ts';
import { boot, type Harness } from '../src/index.ts';
import { acceptanceExpect } from './attack-acceptance.ts';
import { OWNER, ok, rest } from './attack-records.ts';
import { key } from './attack-workflows.ts';

const SLOW = 6 * 60_000;
const TAG = newId().slice(-5).toLowerCase();
const DAY = 24 * 60 * 60_000;
const SAM = 'Sam';

type Contact = { id: string; phone: string | null };
type Agent = { id: string; name: string };
interface Kit {
  smsAgent(definition: Record<string, unknown>, name?: string): Promise<Agent>;
  liveAgent(definition: Record<string, unknown>, name?: string, subAccount?: string): Promise<Agent>;
  ada(): Promise<Contact>;
  bob(): Promise<Contact>;
  textAgent(contact: Contact, body: string, answers: readonly ModelAnswer[], what: string): Promise<{ conversationId: string }>;
  script(answers: readonly ModelAnswer[]): number;
  aiSeen(contactId: string): Promise<Set<string>>;
  nextAiReply(contactId: string, seen: ReadonlySet<string>, what: string): Promise<{ id: string }>;
  noAiReply(contactId: string, seen: ReadonlySet<string>, what: string): Promise<void>;
  away<T>(who: string, fn: () => Promise<T>): Promise<T>;
  userId(who: string): string;
}

let h: Harness;
let K: Kit;
beforeAll(async () => {
  h = await boot({ template: await acceptanceTemplate(), engine: true });
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});
let tests = 0;
beforeEach(async () => {
  if (!h) return;
  h.currentStep = `attack-workflows-ai-handed-off.${++tests}`;
  K = await attackCheck<Kit>('workflows-ai-agents.ts', 'the agent kit', { h, expect: acceptanceExpect });
});

const owner = () => rest(h, OWNER);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let agents = 0;
const named = (what: string) => `${what} ${TAG}-${++agents}`;

async function calm(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await h.engine?.settle();
    await h.dispatch?.settle();
    await h.engine?.settle();
    await pause(750);
  }
}

async function listening(kind: string, options: Record<string, unknown> = {}): Promise<string> {
  const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`ai ${TAG}`], next: null };
  const from = { format: 1, triggers: [{ id: key('t'), kind, options, filter: null, start: step.id }], steps: [step], settings: { reentry: true } };
  const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `${kind} ${JSON.stringify(options)} ${key('w')}`, type: 'marketing', from }), `making a workflow on ${kind}`);
  ok(await owner().call('workflows.publish', { id: made.id }), `publishing a workflow on ${kind}`);
  return made.id;
}

async function handed(workflowId: string, contactId: string, n = 0): Promise<Record<string, unknown>[]> {
  const read = async () => {
    const list = ok<{ enrollments: { id: string; test: boolean }[] }>(await owner().call('workflows.enrollments.list', { workflowId, recordId: contactId, limit: 50 }), 'listing the runs');
    const out: Record<string, unknown>[] = [];
    for (const e of list.enrollments.filter((x) => !x.test).reverse()) {
      const run = ok<{ log: { stepId: string | null; outcome: string; input: unknown }[] }>(await owner().call('workflows.enrollments.get', { id: e.id }), 'reading a run');
      out.push((run.log.find((l) => l.stepId === null && l.outcome === 'started')?.input ?? {}) as Record<string, unknown>);
    }
    return out;
  };
  const until = Date.now() + 20_000;
  while ((await read()).length < n && Date.now() < until) {
    await h.engine?.settle();
    await pause(250);
  }
  await calm();
  return read();
}

async function told(contactId: string): Promise<{ type: string; data: Record<string, unknown> }[]> {
  const { rows } = await h.pools.admin.query<{ type: string; data: Record<string, unknown> }>(
    "SELECT event_type AS type, data FROM outbox_events WHERE kind = 'business' AND event_type IN ('live-ai-agents.handed-off', 'live-ai-agents.followed-up') AND record_id = $1 ORDER BY seq",
    [contactId],
  );
  return rows;
}

const pick = (input: Record<string, unknown> | undefined, keys: string[]) => Object.fromEntries(keys.map((k) => [k, input?.[k] ?? null]));
const HANDED = ['agentId', 'conversationId', 'outcome', 'toAgentId', 'assigneeId'];

describe('ai-agent.handed-off', () => {
  it("a hand-off to a person starts it once on Ada's Contact, handed the agent, the conversation, outcome person and Sam; the person outcome and the agent's option take it, the waiting outcome and another agent's do not", async () => {
    const desk = await K.smsAgent({ tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { userId: K.userId(SAM) } }, named('Front desk'));
    const other = await K.liveAgent({}, named('Billing desk'));
    const wf = {
      any: await listening('ai-agent.handed-off'),
      person: await listening('ai-agent.handed-off', { outcome: 'person' }),
      waiting: await listening('ai-agent.handed-off', { outcome: 'waiting' }),
      desk: await listening('ai-agent.handed-off', { agentId: desk.id }),
      other: await listening('ai-agent.handed-off', { agentId: other.id }),
    };
    const ada = await K.ada();
    const { conversationId } = await K.textAgent(ada, 'Can I talk to a person?', [{ tool: 'live-ai-agents.handoff', input: { to: 'person' } }, { text: 'Sam will be with you shortly.' }], 'Ada asks for a person');
    await calm();
    const runs = { any: await handed(wf.any, ada.id, 1), person: await handed(wf.person, ada.id, 1), waiting: await handed(wf.waiting, ada.id), desk: await handed(wf.desk, ada.id, 1), other: await handed(wf.other, ada.id) };
    expect({
      events: (await told(ada.id)).map((e) => [e.type, e.data['outcome']]),
      any: runs.any.map((r) => pick(r, HANDED)),
      person: runs.person.length,
      waiting: runs.waiting.length,
      desk: runs.desk.length,
      other: runs.other.length,
    }).toEqual({
      events: [['live-ai-agents.handed-off', 'person']],
      any: [{ agentId: desk.id, conversationId, outcome: 'person', toAgentId: null, assigneeId: K.userId(SAM) }],
      person: 1,
      waiting: 0,
      desk: 1,
      other: 0,
    });
  }, SLOW);

  it("a hand-off to another agent starts it once on Bob's Contact, outcome agent with the agent it went to", async () => {
    const billing = await K.liveAgent({ instructions: { prompt: 'You answer questions about invoices.' } }, named('Billing desk'));
    const desk = await K.smsAgent({ tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { agentIds: [billing.id] } }, named('Front desk'));
    const any = await listening('ai-agent.handed-off');
    const toAgent = await listening('ai-agent.handed-off', { outcome: 'agent' });
    const bob = await K.bob();
    await K.textAgent(bob, 'Hi there', [{ text: 'Hello! How can I help?' }], 'Bob says hello');
    const { conversationId } = await K.textAgent(bob, 'A question about my invoice', [{ tool: 'live-ai-agents.handoff', input: { to: { agentId: billing.id } } }, { text: 'Passing you to our billing desk.' }], 'Bob asks about an invoice');
    await calm();
    expect({ any: (await handed(any, bob.id, 1)).map((r) => pick(r, HANDED)), toAgent: (await handed(toAgent, bob.id, 1)).length }).toEqual({
      any: [{ agentId: desk.id, conversationId, outcome: 'agent', toAgentId: billing.id, assigneeId: null }],
      toAgent: 1,
    });
  }, SLOW);

  it('a hand-off to a person with nobody to take it starts it once with outcome waiting, and its run is handed none of the Needs attention words', async () => {
    const desk = await K.smsAgent({ tools: ['conversations.send', 'live-ai-agents.handoff'], handoff: { userId: K.userId(SAM) } }, named('Front desk'));
    const waiting = await listening('ai-agent.handed-off', { outcome: 'waiting' });
    const person = await listening('ai-agent.handed-off', { outcome: 'person' });
    const ada = await K.ada();
    await K.away(SAM, async () => {
      await K.textAgent(ada, 'I need a person please', [{ tool: 'live-ai-agents.handoff', input: { to: 'person' } }, { text: 'Someone will reply to you soon.' }], 'Ada asks for a person while Sam is away');
      await calm();
    });
    const runs = await handed(waiting, ada.id, 1);
    expect({ waiting: runs.map((r) => pick(r, ['agentId', 'outcome', 'assigneeId'])), person: (await handed(person, ada.id)).length, words: JSON.stringify(runs).includes('has nobody to hand conversations to') }).toEqual({
      waiting: [{ agentId: desk.id, outcome: 'waiting', assigneeId: null }],
      person: 0,
      words: false,
    });
  }, SLOW);

  it("an agentId that is no Live AI agent here (Birch's, or one never made) stops the publish, naming the trigger; Acme's own publishes", async () => {
    const mine = await K.liveAgent({}, named('Front desk'));
    const birchs = await K.liveAgent({}, named('Birch desk'), 'Birch');
    const publish = async (kind: string, options: Record<string, unknown>): Promise<string> => {
      const step = { id: key('tag'), kind: 'tags', action: 'add', tags: [`ai ${TAG}`], next: null };
      const trigger = { id: key('t'), kind, options, filter: null, start: step.id };
      const made = ok<{ id: string }>(await owner().call('workflows.create', { name: `Agent check ${key('w')}`, type: 'marketing', from: { format: 1, triggers: [trigger], steps: [step], settings: {} } }), 'drafting');
      const out = await owner().call('workflows.publish', { id: made.id });
      return out.ok ? 'ok' : `${out.error.code}${JSON.stringify(out.error).includes(trigger.id) ? ' naming the trigger' : ''}`;
    };
    expect({
      own: await publish('ai-agent.handed-off', { agentId: mine.id }),
      birch: await publish('ai-agent.handed-off', { agentId: birchs.id }),
      never: await publish('ai-agent.followed-up', { agentId: '01a20000-0000-7000-8000-000000000000' }),
      birchFollowUp: await publish('ai-agent.followed-up', { agentId: birchs.id }),
    }).toEqual({ own: 'ok', birch: 'invalid_input naming the trigger', never: 'invalid_input naming the trigger', birchFollowUp: 'invalid_input naming the trigger' });
  }, SLOW);
});

describe('ai-agent.followed-up', () => {
  it("a follow-up the agent sent after a day of silence starts it once on Ada's Contact, handed the agent, the conversation and its count; another agent's option does not take it", async () => {
    const desk = await K.smsAgent({ followUps: { after: [{ amount: 1, unit: 'days' }], max: 1, purpose: 'informational:follow-up' } }, named('Front desk'));
    const other = await K.liveAgent({}, named('Billing desk'));
    const any = await listening('ai-agent.followed-up');
    const ofOther = await listening('ai-agent.followed-up', { agentId: other.id });
    const ada = await K.ada();
    const { conversationId } = await K.textAgent(ada, 'Hi there', [{ text: 'Hello! How can I help?' }], 'Ada says hello');
    const seen = await K.aiSeen(ada.id);
    K.script([{ text: 'Just checking in: would you like to book a cleaning?' }]);
    await h.clock.advance(DAY + 60_000);
    await K.nextAiReply(ada.id, seen, 'the follow-up after a day of silence');
    await calm();
    expect({
      events: (await told(ada.id)).map((e) => [e.type, e.data['followUp']]),
      any: (await handed(any, ada.id, 1)).map((r) => pick(r, ['agentId', 'conversationId', 'followUp'])),
      ofOther: (await handed(ofOther, ada.id)).length,
    }).toEqual({
      events: [['live-ai-agents.followed-up', 1]],
      any: [{ agentId: desk.id, conversationId, followUp: 1 }],
      ofOther: 0,
    });
  }, SLOW);

  it('a follow-up that came due with nothing to send (the model answered nothing), and one the Contact answered before it was due, start nothing', async () => {
    await K.smsAgent({ followUps: { after: [{ amount: 1, unit: 'days' }], max: 2, purpose: 'informational:follow-up' } }, named('Front desk'));
    const any = await listening('ai-agent.followed-up');
    const bob = await K.bob();
    await K.textAgent(bob, 'Hi there', [{ text: 'Hello! How can I help?' }], 'Bob says hello');
    const seen = await K.aiSeen(bob.id);
    K.script([{ text: '' }, { text: '' }, { text: '' }, { text: '' }, { text: '' }]);
    await h.clock.advance(DAY + 60_000);
    await K.noAiReply(bob.id, seen, 'nothing is sent when the model has nothing to say');
    await calm();
    const quiet = { events: (await told(bob.id)).length, runs: (await handed(any, bob.id)).length };
    const ada = await K.ada();
    await K.textAgent(ada, 'Hi there', [{ text: 'Hello! How can I help?' }], 'Ada says hello');
    await h.clock.advance(DAY / 2);
    await K.textAgent(ada, 'Still thinking about it', [{ text: 'No problem, take your time.' }], 'Ada answers before the follow-up is due');
    const adaSeen = await K.aiSeen(ada.id);
    K.script([{ text: 'This follow-up must not go.' }]);
    await h.clock.advance(DAY / 2 + 60 * 60_000);
    await K.noAiReply(ada.id, adaSeen, 'no follow-up once Ada answered');
    await calm();
    expect({ quiet, answered: { events: (await told(ada.id)).length, runs: (await handed(any, ada.id)).length } }).toEqual({
      quiet: { events: 0, runs: 0 },
      answered: { events: 0, runs: 0 },
    });
  }, SLOW);
});
