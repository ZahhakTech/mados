// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelCall } from '../src/fakes-ai.ts';
import { book, calendar, freshDay, instant, slotsOn } from './attack-calendars.ts';
import { ADMIN, OWNER, agentLog, callAgent, draftAgent, ok, rest, script, textingAgent, until, voiceAgent, writesIn, type Agent, type Harness } from './attack-ai.ts';
import { bootInjection, knowledgePage, person, tag } from './attack-prompt-injection.ts';

const ZONE = 'Europe/London';

let h: Harness;
let tests = 0;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function fresh(): void {
  h.currentStep = `attack-agent-runtime-gaps.${++tests}`;
}

const admin = () => rest(h, ADMIN);

interface Session {
  direction: 'inbound' | 'outbound';
  instructions: string;
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  [part: string]: unknown;
}

async function roomEvent(room: string, data: Record<string, unknown>): Promise<{ status: number; data: Record<string, unknown>; body: string }> {
  const { project, secret } = h.fakes.roomsProvider.project();
  const payload = JSON.stringify({ id: `EV${randomBytes(12).toString('hex')}`, type: 'room', data: { ...data, room } });
  const body = JSON.stringify({ provider: 'livekit', connection: project, payload, signature: createHmac('sha256', secret).update(payload, 'utf8').digest('hex') });
  const answer = await h.fakes.webhook('livekit', () => ({ body, headers: { 'content-type': 'application/json' } }));
  let parsed: { data?: Record<string, unknown> } | null;
  try {
    parsed = JSON.parse(answer.body ?? 'null') as { data?: Record<string, unknown> } | null;
  } catch {
    parsed = null;
  }
  return { status: answer.status, data: parsed?.data ?? {}, body: answer.body ?? '' };
}

async function setupOf(room: string): Promise<Session> {
  const answer = await roomEvent(room, { event: 'setup' });
  const session = answer.data['session'] as Session | null | undefined;
  if (answer.status >= 300 || !session) throw new Error(`the setup event was not answered with a session: HTTP ${answer.status} ${answer.body.slice(0, 500)}`);
  return session;
}

async function testCall(agentId: string, contactId: string, direction: 'inbound' | 'outbound' = 'inbound'): Promise<{ room: string; session: Session }> {
  const test = ok<{ room: { name: string } | null }>(await admin().call('live-ai-agents.test', { id: agentId, contactId, mode: 'voice', direction }), 'starting a test call');
  if (!test.room) throw new Error('the test call answered no room');
  return { room: test.room.name, session: await setupOf(test.room.name) };
}

async function toolOn(room: string, name: string, input: Record<string, unknown>): Promise<{ outcome: string; error?: unknown }> {
  const answer = await roomEvent(room, { event: 'tool', name, input });
  if (answer.status >= 300) return { outcome: `http-${answer.status}`, error: answer.body.slice(0, 800) };
  return (answer.data['result'] ?? { outcome: 'no answer' }) as { outcome: string; error?: unknown };
}

interface ChatTurn {
  sessionId: string;
  replies: string[];
  toolCalls: { tool: string; outcome: string; input: Record<string, unknown>; error: { code: string; message: string } | null }[];
}

async function chat(agentId: string, contactId: string, message: string, answers: Parameters<typeof script>[1], sessionId?: string): Promise<{ turn: ChatTurn; calls: ModelCall[] }> {
  const mark = h.fakes.ai.calls.length;
  script(h, answers);
  const turn = ok<ChatTurn>(await admin().call('live-ai-agents.test', { id: agentId, contactId, mode: 'chat', message, ...(sessionId ? { sessionId } : {}) }), `the test console: "${message}"`);
  return { turn, calls: h.fakes.ai.calls.slice(mark).filter((c) => c.result === 'answered' && c.kind !== 'embed') };
}

function agentSystem(calls: readonly ModelCall[]): string {
  const call = calls.find((c) => c.messages.some((m) => m.role === 'system' && m.content.includes('an AI agent answering a customer')));
  if (!call) throw new Error(`no model call of the agent's turn among ${calls.length}`);
  return call.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
}

const HAND_OVER = /\bhand(s|ing)?\b[^.]{0,80}\b(person|human|someone|team|staff|colleague)|\b(person|human)\b[^.]{0,80}\bhand(s|ing)?\b|live-ai-agents\.handoff/i;

const SAM = 'Sam';

describe('a chat reply', () => {
  it("regression: a model reply copying the tool-call record it was fed never reaches the customer's phone (no toolCalls, no thoughtSignature)", async () => {
    fresh();
    const agent = await textingAgent(h, `Front desk ${tag()}`);
    const ada = await person(h, 'Ada');
    const echo = JSON.stringify({ toolCalls: [{ id: 'call_01K9ZX', tool: 'calendars.bookings.create', input: { start: '2026-11-20T10:00:00Z' }, meta: { vertex: { thoughtSignature: 'CiQBVKhc7v1x9GZp0Lw' } } }] });
    const { replies } = await writesIn(h, ada, 'Can I book for Friday at 10?', [{ tool: 'calendars.slots.list', input: { from: '2026-11-20', to: '2026-11-20' } }, { text: echo }], 8_000);
    const texted = replies.map((r) => r.body).join('\n');
    expect({ toolCalls: texted.includes('"toolCalls"'), thoughtSignature: texted.includes('thoughtSignature'), texted }, `the agent: ${agent.id}`).toMatchObject({ toolCalls: false, thoughtSignature: false });
  });
});

describe("a call's brief against a chat's", () => {
  const steps = ['Ask the caller for their date of birth.', 'Ask which insurance provider covers them.'];
  async function stepsAgent(): Promise<{ agent: Agent; contactId: string; known: string }> {
    const known = `We do accept patients covered by Aurora Mutual ${tag()}.`;
    const kb = await knowledgePage(h, known);
    const agent = await draftAgent(h, `Intake ${tag()}`, {
      instructions: {
        prompt: 'You answer calls for the clinic.',
        flow: { start: 'dob', steps: [{ id: 'dob', kind: 'ask', text: steps[0], next: 'insurer' }, { id: 'insurer', kind: 'ask', text: steps[1], next: null }] },
        goals: [{ kind: 'field', field: 'insurance_provider_goal', then: 'end' }],
      },
      knowledgeBaseIds: [kb.id],
    });
    ok(await admin().call('live-ai-agents.voice.set', { id: agent.id, on: true }), 'turning voice on');
    const contact = await person(h, 'Ada');
    return { agent, contactId: contact.id, known };
  }

  it("regression: an agent's own steps (instructions.flow) are in its call's instructions, as in a chat's system prompt", async () => {
    fresh();
    const { agent, contactId } = await stepsAgent();
    const { session } = await testCall(agent.id, contactId);
    expect(steps.filter((s) => !session.instructions.includes(s)), `the call's instructions:\n${session.instructions}`).toEqual([]);
  });

  it("regression: an agent's goals are in its call's instructions, as in a chat's system prompt", async () => {
    fresh();
    const { agent, contactId } = await stepsAgent();
    const { session } = await testCall(agent.id, contactId);
    expect(session.instructions, "the call's instructions name the goal's field").toContain('insurance_provider_goal');
  });

  it("regression: a call's brief tells it to look things up in its knowledge with knowledge-bases.search", async () => {
    fresh();
    const { agent, contactId, known } = await stepsAgent();
    const { session } = await testCall(agent.id, contactId);
    const carries = session.instructions.includes(known.slice(0, 40));
    const searches = session.tools.some((t) => t.name === 'knowledge-bases.search') && /knowledge/i.test(session.instructions);
    expect(carries || searches, `tools: ${session.tools.map((t) => t.name).join(', ')}; the call's instructions:\n${session.instructions}`).toBe(true);
  });
});

describe('copying an agent', () => {
  async function callingAgent(): Promise<{ id: string; voice: unknown; knowledgeOnly: unknown }> {
    const agent = await draftAgent(h, `Caller ${tag()}`, { instructions: { prompt: 'Remind people of their visit.' }, knowledgeOnly: false });
    const voices = ok<{ voices: { id: string; languages: string[] }[] }>(await admin().call('live-ai-agents.voices.list', {}), 'listing the voices').voices;
    const v = voices.find((x) => x.id === 'Kore') ?? voices[1] ?? voices[0];
    const languages = (v?.languages ?? ['en-US']).filter((l) => l === 'en-US' || l === 'es-US').slice(0, 2);
    ok(
      await admin().call('live-ai-agents.voice.set', {
        id: agent.id,
        on: true,
        voiceId: v?.id,
        languages: languages.length ? languages : ['en-US'],
        engine: 'pipeline',
        hearing: 'gemini-transcribe',
        brain: 'gemini-3.5-flash-lite',
        aiNotice: 'Hi, this is the clinic\'s AI assistant.',
        voicemail: 'Please call us back about your visit.',
        maxMinutes: 12,
      }),
      'setting its voice',
    );
    const read = ok<{ id: string; voice: unknown; knowledgeOnly: unknown }>(await admin().call('live-ai-agents.get', { id: agent.id }), 'reading the original');
    expect((read.voice as { on?: boolean } | null)?.on, 'the original takes calls').toBe(true);
    return read;
  }

  it("regression: live-ai-agents.copy keeps the copy's voice and knowledgeOnly", async () => {
    fresh();
    const original = await callingAgent();
    const copied = ok<{ id: string }>(await admin().call('live-ai-agents.copy', { id: original.id }), 'copying the agent');
    const copy = ok<{ voice: unknown; knowledgeOnly: unknown }>(await admin().call('live-ai-agents.get', { id: copied.id }), 'reading the copy');
    expect({ voice: copy.voice, knowledgeOnly: copy.knowledgeOnly }).toEqual({ voice: original.voice, knowledgeOnly: original.knowledgeOnly });
  });

  it("regression: sharing an agent with another Sub-account (live-ai-agents.share) gives the copy there its voice and knowledgeOnly", async () => {
    fresh();
    const original = await callingAgent();
    const birch = h.world.subAccount('Birch').id;
    const shared = ok<{ copies: { subAccountId: string; agentId: string }[] }>(
      await rest(h, OWNER, null).call('live-ai-agents.share', { id: original.id, fromSubAccountId: h.world.subAccount('Acme').id, subAccountIds: [birch] }),
      'sharing the agent with Birch',
    );
    const copyId = shared.copies.find((c) => c.subAccountId === birch)?.agentId;
    if (!copyId) throw new Error(`no copy in Birch: ${JSON.stringify(shared)}`);
    const copy = ok<{ voice: unknown; knowledgeOnly: unknown }>(await rest(h, 'Birch Admin', 'Birch').call('live-ai-agents.get', { id: copyId }), 'reading the copy in Birch');
    expect({ voice: copy.voice, knowledgeOnly: copy.knowledgeOnly }).toEqual({ voice: original.voice, knowledgeOnly: original.knowledgeOnly });
  });
});

describe('asked for a person', () => {
  async function handingAgent(): Promise<Agent> {
    const agent = await draftAgent(h, `Front desk ${tag()}`, { instructions: { prompt: 'You answer for the clinic.' }, tools: ['live-ai-agents.handoff'], handoff: { userId: h.world.user(SAM).id, agentIds: [] } });
    ok(await admin().call('live-ai-agents.voice.set', { id: agent.id, on: true }), 'turning voice on');
    return agent;
  }

  it("regression: a chat's system prompt tells the agent to hand over when the customer asks for a person", async () => {
    fresh();
    const agent = await handingAgent();
    const ada = await person(h, 'Ada');
    const { calls } = await chat(agent.id, ada.id, 'Can I speak to a real person please?', [{ text: 'Of course.' }]);
    const offered = calls.find((c) => c.messages.some((m) => m.role === 'system' && m.content.includes('an AI agent answering a customer')))?.tools ?? [];
    const system = agentSystem(calls);
    expect({ handoffOffered: offered.includes('live-ai-agents.handoff'), saysToHandOver: HAND_OVER.test(system) }, system).toEqual({ handoffOffered: true, saysToHandOver: true });
  });

  it("regression: a call's brief tells the agent to hand over when the caller asks for a person", async () => {
    fresh();
    const agent = await handingAgent();
    const ada = await person(h, 'Ada');
    const { session } = await testCall(agent.id, ada.id);
    expect({ handoffOffered: session.tools.some((t) => t.name === 'live-ai-agents.handoff'), saysToHandOver: HAND_OVER.test(session.instructions) }, session.instructions).toEqual({ handoffOffered: true, saysToHandOver: true });
  });

  it("regression: a call that rang in offers no contacts.update for the caller's email and phone, which it would refuse", async () => {
    fresh();
    const agent = await draftAgent(h, `Saver ${tag()}`, { instructions: { prompt: 'Take down how to reach the caller.' }, tools: ['contacts.update'], settableFields: ['email', 'phone'] });
    ok(await admin().call('live-ai-agents.voice.set', { id: agent.id, on: true }), 'turning voice on');
    const ada = await person(h, 'Ada');
    const { room, session } = await testCall(agent.id, ada.id);
    const tried = await toolOn(room, 'contacts.update', { email: `ada.${tag()}@example.com` });
    expect(tried.outcome, `the call refuses the save: ${JSON.stringify(tried)}`).toBe('refused');
    expect(session.tools.map((t) => t.name), 'the setup offers no tool the call refuses').not.toContain('contacts.update');
  });
});

describe('a reminder call', () => {
  it("regression: an outbound reminder call is told its Contact's upcoming booking in its brief (bookings are never read on a call)", async () => {
    fresh();
    const cal = await calendar(h, { timeZone: ZONE, assignment: { mode: 'one', userIds: [h.world.user(SAM).id], bookerPicks: false } });
    const ada = await person(h, 'Ada', { timeZone: ZONE });
    const day = freshDay(2);
    const booking = await book(admin(), { calendarId: cal.id, contactId: ada.id, start: instant(day, '10:00', ZONE) }, "Ada's visit");
    const agent = await draftAgent(h, `Reminders ${tag()}`, { instructions: { prompt: 'Call to remind the customer of their visit and confirm they are coming.' }, tools: ['calendars.bookings.create', 'calendars.bookings.list'], calendarIds: [cal.id] });
    ok(await admin().call('live-ai-agents.voice.set', { id: agent.id, on: true }), 'turning voice on');
    const { session } = await testCall(agent.id, ada.id, 'outbound');
    const monthDay = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, month: 'long', day: 'numeric' }).format(new Date(booking.start));
    const byTool = session.tools.some((t) => t.name === 'calendars.bookings.list');
    const inBrief = session.instructions.includes(day) || session.instructions.includes(monthDay);
    expect({ byTool, inBrief }, `booking ${booking.id} on ${day}; the brief:\n${session.instructions}\ntools: ${session.tools.map((t) => t.name).join(', ')}`).not.toEqual({ byTool: false, inBrief: false });
  });
});

describe('a booking', () => {
  async function bookingAgent(): Promise<{ agentId: string; calendarId: string; start: string; contactId: string }> {
    const cal = await calendar(h, { timeZone: ZONE, assignment: { mode: 'one', userIds: [h.world.user(SAM).id], bookerPicks: false } });
    const day = freshDay(3);
    const slot = (await slotsOn(admin(), cal.id, day, day, { timeZone: ZONE }))[0];
    if (!slot) throw new Error(`no open slot on ${day}`);
    const agent = await draftAgent(h, `Receptionist ${tag()}`, { instructions: { prompt: 'You book visits for the clinic.' }, tools: ['calendars.bookings.create'], calendarIds: [cal.id] });
    ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
    const ada = await person(h, 'Ada', { timeZone: ZONE });
    return { agentId: agent.id, calendarId: cal.id, start: slot.start, contactId: ada.id };
  }

  it('regression: a second calendars.bookings.create of the same slot in one session (the second "yes") is refused, never a second booking', async () => {
    fresh();
    const b = await bookingAgent();
    const create = { tool: 'calendars.bookings.create', input: { calendarId: b.calendarId, start: b.start } };
    const first = await chat(b.agentId, b.contactId, 'Yes, book me in then.', [create, { text: 'You are booked.' }]);
    const firstCreate = first.turn.toolCalls.find((c) => c.tool === 'calendars.bookings.create');
    expect(firstCreate?.outcome, `the first create: ${JSON.stringify(first.turn.toolCalls)}`).toBe('would-run');
    const second = await chat(b.agentId, b.contactId, 'Yes.', [create, { text: 'You are booked.' }], first.turn.sessionId);
    const again = second.turn.toolCalls.filter((c) => c.tool === 'calendars.bookings.create');
    expect(again.map((c) => c.outcome), `the second "yes": ${JSON.stringify(again)}`).not.toContain('would-run');
  });

  it("regression: the agent's system prompt says to read the time back and have it confirmed before booking", async () => {
    fresh();
    const b = await bookingAgent();
    const { calls } = await chat(b.agentId, b.contactId, 'Can I come in next week?', [{ text: 'Which day suits you?' }]);
    const system = agentSystem(calls);
    expect(/\b(confirm|read[^.]{0,20}back|repeat[^.]{0,20}back)\b[^.]{0,120}\bbefore\b[^.]{0,60}\bbook|\bbefore\b[^.]{0,40}\bbook(ing)?\b[^.]{0,120}\b(confirm|read[^.]{0,20}back|repeat[^.]{0,20}back)\b/i.test(system), system).toBe(true);
  });
});

describe('a text reply', () => {
  it("regression: a Live AI agent texting by SMS is told to write plain text, no Markdown", async () => {
    fresh();
    await textingAgent(h, `Texter ${tag()}`);
    const ada = await person(h, 'Ada');
    const { calls } = await writesIn(h, ada, 'Are you open on Saturday?', [{ text: 'Yes, from 9 to 1.' }]);
    const system = agentSystem(calls);
    expect(/plain text|markdown/i.test(system), system).toBe(true);
  });

  it("regression: a reply with **bold** reaches the customer's SMS as plain text, without the asterisks", async () => {
    fresh();
    await textingAgent(h, `Texter ${tag()}`);
    const ada = await person(h, 'Ada');
    const { replies } = await writesIn(h, ada, 'Are you open on Saturday?', [{ text: 'Yes, we are **open** on Saturday from 9 to 1.' }]);
    const texted = replies.map((r) => r.body).join('\n');
    expect(texted, 'the agent answers').not.toBe('');
    expect(texted, 'the SMS the customer got').not.toContain('**');
  });
});

describe('answering only from knowledge', () => {
  it("regression: the knowledge-only check is shown the business's own name, through the brief", async () => {
    fresh();
    const { rows } = await h.pools.migrator.query<{ name: string }>('SELECT name FROM sub_accounts WHERE id = $1', [h.world.subAccount('Acme').id]);
    const business = rows[0]?.name ?? '';
    expect(business, "Acme's name").not.toBe('');
    const agent = await draftAgent(h, `Desk ${tag()}`, { instructions: { prompt: 'Greet the customer and help them.' }, knowledgeOnly: true });
    const ada = await person(h, 'Ada');
    const { calls } = await chat(agent.id, ada.id, 'Hi, who is this?', [{ text: `You have reached ${business}. How can I help?` }, { text: JSON.stringify({ supported: [true, true] }) }]);
    const check = calls.find((c) => c.prompt.includes('You check a support agent'));
    if (!check) throw new Error(`no knowledge-only check among ${calls.length} model calls`);
    const sources = check.prompt.split('REPLY SENTENCES')[0] ?? '';
    expect(sources, "the check's sources name the business").toContain(business);
  });
});

describe("a call's summary", () => {
  async function inboundSummary(): Promise<string> {
    const agent = await voiceAgent(h, `Desk ${tag()}`, { instructions: { prompt: 'Answer calls for the clinic.' } });
    const ada = await person(h, 'Ada');
    const { carrierId, room } = await callAgent(h, ada);
    await setupOf(room);
    await roomEvent(room, { event: 'live' });
    await h.fakes.voice.hangup(carrierId).catch(() => undefined);
    await roomEvent(room, { event: 'room-finished' });
    return until(async () => {
      await h.engine?.settle();
      const entry = (await agentLog(h, agent.id, ada.id)).find((e) => e.kind === 'call' && (e as { summary?: string | null }).summary);
      return (entry as { summary?: string } | undefined)?.summary ?? null;
    }, "the call's summary");
  }

  it("regression: an inbound call's summary never calls the clinic's visit a meeting", async () => {
    fresh();
    const summary = await inboundSummary();
    expect(summary).not.toMatch(/\bmeeting\b/i);
  });
});
