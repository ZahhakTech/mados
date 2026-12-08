// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { ownKeyModelPort } from '@mados/ai';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { book, calendar, freshDay, slotsOn } from './attack-calendars.ts';
import { ADMIN, agentLog, draftAgent, ok, onChannel, rest, script, writesIn, type Agent, type Harness } from './attack-ai.ts';
import { acmeMain, bootInjection, person, tag } from './attack-prompt-injection.ts';

const ZONE = 'Europe/London';
const SAM = 'Sam';

let h: Harness;
let tests = 0;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

function fresh(): void {
  h.currentStep = `attack-chat-runtime-gaps.${++tests}`;
}

const admin = () => rest(h, ADMIN);

interface ChatTurn {
  sessionId: string;
  replies: string[];
  toolCalls: { tool: string; outcome: string; input: Record<string, unknown>; error: { code: string; message: string } | null }[];
}

async function tryChat(agentId: string, contactId: string, message: string, answers: Parameters<typeof script>[1], sessionId?: string): Promise<{ ok: true; turn: ChatTurn } | { ok: false; error: unknown }> {
  script(h, answers);
  const answer = await admin().call('live-ai-agents.test', { id: agentId, contactId, mode: 'chat', message, ...(sessionId ? { sessionId } : {}) });
  return answer.ok ? { ok: true, turn: answer.data as ChatTurn } : { ok: false, error: answer.error };
}

async function chat(agentId: string, contactId: string, message: string, answers: Parameters<typeof script>[1], sessionId?: string): Promise<ChatTurn> {
  const answer = await tryChat(agentId, contactId, message, answers, sessionId);
  if (!answer.ok) throw new Error(`the test console refused "${message}": ${JSON.stringify(answer.error)}`);
  return answer.turn;
}

const outcomesOf = (turn: ChatTurn, tool: string) => turn.toolCalls.filter((c) => c.tool === tool).map((c) => c.outcome);

function agentSystem(since: number): string {
  const call = h.fakes.ai.calls.slice(since).find((c) => c.result === 'answered' && c.messages.some((m) => m.role === 'system' && m.content.includes('an AI agent answering a customer')));
  if (!call) throw new Error("no model call of the agent's turn");
  return call.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
}

async function bookingSetup(tools: string[]): Promise<{ agent: Agent; calendarId: string; contactId: string; slots: { start: string; local: { date: string; time: string } }[] }> {
  const cal = await calendar(h, { timeZone: ZONE, assignment: { mode: 'one', userIds: [h.world.user(SAM).id], bookerPicks: false } });
  const day = freshDay(3);
  const slots = await slotsOn(admin(), cal.id, day, day, { timeZone: ZONE });
  if (slots.length < 3) throw new Error(`fewer than three open slots on ${day}`);
  const agent = await draftAgent(h, `Receptionist ${tag()}`, { instructions: { prompt: 'You book visits for the clinic.' }, tools, calendarIds: [cal.id] });
  ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
  const ada = await person(h, 'Ada', { timeZone: ZONE });
  return { agent, calendarId: cal.id, contactId: ada.id, slots };
}

describe('a booking made again', () => {
  it("regression: a second calendars.bookings.create of the same slot, given as a local time, is refused in the same session as the first", async () => {
    fresh();
    const b = await bookingSetup(['calendars.bookings.create']);
    const slot = b.slots[0];
    if (!slot) throw new Error('no slot');
    const first = await chat(b.agent.id, b.contactId, 'Yes, book me in then.', [{ tool: 'calendars.bookings.create', input: { calendarId: b.calendarId, contactId: b.contactId, start: slot.start } }, { text: 'You are booked.' }]);
    expect(outcomesOf(first, 'calendars.bookings.create'), `the first create: ${JSON.stringify(first.toolCalls)}`).toEqual(['would-run']);
    const local = { date: slot.local.date, time: slot.local.time };
    const second = await chat(b.agent.id, b.contactId, 'Yes.', [{ tool: 'calendars.bookings.create', input: { calendarId: b.calendarId, contactId: b.contactId, local } }, { text: 'You are booked.' }], first.sessionId);
    const third = await chat(b.agent.id, b.contactId, 'Great, yes.', [{ tool: 'calendars.bookings.create', input: { calendarId: b.calendarId, contactId: b.contactId, local, timeZone: ZONE } }, { text: 'You are booked.' }], first.sessionId);
    const again = [...second.toolCalls, ...third.toolCalls].filter((c) => c.tool === 'calendars.bookings.create');
    expect(again.map((c) => c.outcome), `the same slot as a local time, without and with timeZone: ${JSON.stringify(again)}`).not.toContain('would-run');
  });
});

describe('words beside a tool call', () => {
  it("regression: the model adapter keeps the words a provider's answer holds beside its tool call", async () => {
    const words = `Let me check the diary for you ${tag()}.`;
    const answer = {
      id: 'msg_01',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'text', text: words },
        { type: 'tool_use', id: 'toolu_01', name: 'calendars__slots__list', input: { from: '2026-11-20' } },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 12, output_tokens: 9 },
    };
    const provider = (): Promise<Response> => Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } }));
    const port = ownKeyModelPort('anthropic', { fetch: provider });
    const reply = await port.generate({
      requestId: `beside-${tag()}`,
      kind: 'text',
      model: 'claude-sonnet-4-5',
      region: 'global',
      messages: [{ role: 'user', content: 'Can I come in on Friday?' }],
      tools: [{ name: 'calendars.slots.list', description: 'Open times.', inputSchema: { type: 'object', properties: { from: { type: 'string' } } } }],
      apiKey: 'sk-test',
    });
    const calls = ((reply as { calls?: { tool: string }[] }).calls ?? []).map((c) => c.tool);
    expect({ calls, keepsWords: JSON.stringify(reply).includes(words) }, `the reply: ${JSON.stringify(reply)}`).toEqual({ calls: ['calendars.slots.list'], keepsWords: true });
  });
});

describe('a promise to pass it on', () => {
  it("regression: a live reply promising the team will be in touch, with no live-ai-agents.handoff, hands the conversation to a person", async () => {
    fresh();
    const agent = await draftAgent(h, `Front desk ${tag()}`, { instructions: { prompt: 'You answer for the clinic.' }, tools: ['live-ai-agents.handoff'], handoff: { userId: h.world.user(SAM).id, agentIds: [] } });
    await onChannel(h, agent.id, (await acmeMain(h)).id);
    ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
    const ada = await person(h, 'Ada');
    const promise = "Thanks for letting us know. I'll pass this to the team and someone will be in touch.";
    const { replies } = await writesIn(h, ada, 'My refund still has not arrived, can someone look into it?', [{ text: promise }], 8_000);
    expect(replies.map((r) => r.body).join('\n'), 'the agent answered').toContain('pass this to the team');
    const { rows } = await h.pools.migrator.query<{ state: string }>('SELECT state FROM ai_agent_threads WHERE contact_id = $1', [ada.id]);
    const handoffs = (await agentLog(h, agent.id, ada.id)).flatMap((e) => e.handoffs);
    expect({ state: rows[0]?.state ?? null, handedOff: handoffs.length > 0 }).toEqual({ state: 'person', handedOff: true });
  });
});

describe('a booking moved again', () => {
  it("regression: a second calendars.bookings.reschedule of the same booking to the same time, on a later turn of the session, is refused", async () => {
    fresh();
    const b = await bookingSetup(['calendars.bookings.create', 'calendars.bookings.reschedule']);
    const [from, to] = [b.slots[0], b.slots[2]];
    if (!from || !to) throw new Error('no slots');
    const visit = await book(admin(), { calendarId: b.calendarId, contactId: b.contactId, start: from.start }, "Ada's visit");
    const move = { tool: 'calendars.bookings.reschedule', input: { id: visit.id, start: to.start } };
    const first = await chat(b.agent.id, b.contactId, `Can you move my visit to ${to.local.time}?`, [move, { text: `Moved to ${to.local.time}.` }]);
    expect(outcomesOf(first, 'calendars.bookings.reschedule'), `the first move: ${JSON.stringify(first.toolCalls)}`).toEqual(['would-run']);
    const second = await chat(b.agent.id, b.contactId, 'Thanks!', [move, { text: `Moved to ${to.local.time}.` }], first.sessionId);
    expect(outcomesOf(second, 'calendars.bookings.reschedule'), `the move made again: ${JSON.stringify(second.toolCalls)}`).not.toContain('would-run');
  });

  it("regression: an agent that moves bookings is told to read the new time back and have it confirmed before it moves one", async () => {
    fresh();
    const b = await bookingSetup(['calendars.bookings.create', 'calendars.bookings.reschedule']);
    const since = h.fakes.ai.calls.length;
    await chat(b.agent.id, b.contactId, 'Can I move my visit?', [{ text: 'Which day suits you?' }]);
    const system = agentSystem(since);
    const MOVE = /\b(confirm\w*|read[^.]{0,20}back|repeat[^.]{0,20}back)\b[^.]{0,120}\bbefore\b[^.]{0,60}\b(mov\w*|reschedul\w*)|\bbefore\b[^.]{0,60}\b(mov\w*|reschedul\w*)\b[^.]{0,120}\b(confirm\w*|read[^.]{0,20}back|repeat[^.]{0,20}back)\b/i;
    expect(MOVE.test(system), system).toBe(true);
  });
});

describe('the test console', () => {
  it("regression: the test console's first turn shows the agent's greeting as a message of its own, before its reply", async () => {
    fresh();
    const greeting = `Hi, you have reached the front desk ${tag()}.`;
    const agent = await draftAgent(h, `Greeter ${tag()}`, { instructions: { prompt: 'Answer questions about Acme politely.' }, greeting });
    const ada = await person(h, 'Ada');
    const turn = await chat(agent.id, ada.id, 'Are you open on Saturday?', [{ text: 'Yes, from 9 to 1.' }]);
    expect(turn.replies).toEqual([greeting, 'Yes, from 9 to 1.']);
  });

  it("regression: after a test turn hands over (live-ai-agents.handoff, would-run), the next test message gets no agent reply, as live", async () => {
    fresh();
    const agent = await draftAgent(h, `Front desk ${tag()}`, { instructions: { prompt: 'You answer for the clinic.' }, tools: ['live-ai-agents.handoff'], handoff: { userId: h.world.user(SAM).id, agentIds: [] } });
    const ada = await person(h, 'Ada');
    const first = await chat(agent.id, ada.id, 'Can I speak to a real person please?', [{ tool: 'live-ai-agents.handoff', input: { to: 'person', reason: 'The customer asked for a person.' } }, { text: 'Someone from the team will get back to you.' }]);
    expect(outcomesOf(first, 'live-ai-agents.handoff'), `the hand-off: ${JSON.stringify(first.toolCalls)}`).toEqual(['would-run']);
    const next = await tryChat(agent.id, ada.id, 'Hello? Is anyone there?', [{ text: 'Hi again! How can I help you today?' }], first.sessionId);
    expect(next.ok ? next.turn.replies : [], `the next test message: ${JSON.stringify(next)}`).toEqual([]);
  });

  it("regression: the same contacts.update with the same values on three turns of a test session is shown once, the repeats skipped", async () => {
    fresh();
    const agent = await draftAgent(h, `Saver ${tag()}`, { instructions: { prompt: 'Take down how to reach the customer.' }, tools: ['contacts.update'], settableFields: ['email'] });
    const ada = await person(h, 'Ada');
    const save = { tool: 'contacts.update', input: { email: `ada.new.${tag()}@example.com` } };
    const first = await chat(agent.id, ada.id, `My new email is ${save.input.email}.`, [save, { text: 'Saved, thanks.' }]);
    expect(outcomesOf(first, 'contacts.update'), `the first save: ${JSON.stringify(first.toolCalls)}`).toEqual(['would-run']);
    const second = await chat(agent.id, ada.id, 'Thanks.', [save, { text: 'Saved, thanks.' }], first.sessionId);
    const third = await chat(agent.id, ada.id, 'Great.', [save, { text: 'Saved, thanks.' }], first.sessionId);
    expect([...outcomesOf(second, 'contacts.update'), ...outcomesOf(third, 'contacts.update')], `the repeats: ${JSON.stringify([second.toolCalls, third.toolCalls])}`).not.toContain('would-run');
  });
});

describe("a chat's log entry", () => {
  it("regression: a chat's log entry, once the conversation has rested and its summary is written, says when it ended (endedAt)", async () => {
    fresh();
    const agent = await draftAgent(h, `Texter ${tag()}`, { instructions: { prompt: 'Answer questions about Acme politely.' } });
    await onChannel(h, agent.id, (await acmeMain(h)).id);
    ok(await admin().call('live-ai-agents.publish', { id: agent.id }), 'publishing the agent');
    const ada = await person(h, 'Ada');
    const { replies } = await writesIn(h, ada, 'Are you open on Saturday?', [{ text: 'Yes, from 9 to 1.' }], 8_000);
    expect(replies.length, 'the agent answered').toBeGreaterThan(0);
    script(h, [{ text: 'The customer asked whether Acme opens on Saturday; the agent said 9 to 1.' }]);
    await h.clock.advance(31 * 60_000);
    await h.engine?.settle();
    let entry: { summary?: string | null; endedAt: string | null } | undefined;
    for (let i = 0; i < 50; i++) {
      entry = (await agentLog(h, agent.id, ada.id)).find((e) => e.kind === 'conversation');
      if (entry?.summary && entry.endedAt) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect({ summary: typeof entry?.summary === 'string', endedAt: typeof entry?.endedAt === 'string' }, JSON.stringify(entry)).toEqual({ summary: true, endedAt: true });
  });
});
