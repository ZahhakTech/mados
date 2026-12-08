// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { createHmac, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { callAgent, said, voiceAgent, type Agent } from './attack-ai.ts';
import { ADMIN, bootInjection, ok, pause, person, rest, tag, until, type Driver, type Harness, type Person } from './attack-prompt-injection.ts';

const SAM = 'Sam';
const DAY = 86_400_000;
const ZONE = 'UTC';

let h: Harness;
beforeAll(async () => {
  h = await bootInjection();
}, 10 * 60_000);
afterAll(async () => {
  await h?.close();
});

const admin = (): Driver => rest(h, ADMIN);
let made = 0;
const fresh = (prefix: string): string => `${prefix}${tag()}${++made}`;

const ZONES = ['America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York', 'America/Sao_Paulo', 'UTC', 'Europe/Paris', 'Europe/Athens', 'Asia/Dubai', 'Asia/Dhaka', 'Asia/Shanghai', 'Asia/Tokyo', 'Australia/Brisbane', 'Pacific/Auckland', 'Pacific/Honolulu'];
const hourIn = (z: string): number => Number(new Intl.DateTimeFormat('en-GB', { timeZone: z, hour: '2-digit', hourCycle: 'h23' }).format(new Date(h.clock.now())));
function daytimeZone(): string {
  const found = ZONES.find((z) => [10, 11, 12, 13, 14, 15, 16].includes(hourIn(z)));
  if (!found) throw new Error('no zone is in daytime now');
  return found;
}
const callee = (name: string): Promise<Person> => person(h, name, { timeZone: daytimeZone() });

interface Session {
  direction: 'inbound' | 'outbound';
  instructions: string;
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
}
interface ToolAnswer {
  outcome: string;
  result?: unknown;
  error?: string;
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

async function toolOn(room: string, name: string, input: Record<string, unknown>): Promise<ToolAnswer> {
  const answer = await roomEvent(room, { event: 'tool', name, input });
  if (answer.status >= 300) return { outcome: `http-${answer.status}`, error: answer.body.slice(0, 1500) };
  return (answer.data['result'] ?? { outcome: 'no answer' }) as ToolAnswer;
}

async function saidOn(room: string, from: 'contact' | 'agent', text: string): Promise<void> {
  const answer = await roomEvent(room, { event: 'said', from, text });
  if (answer.status >= 300) throw new Error(`the said event was refused: HTTP ${answer.status} ${answer.body.slice(0, 500)}`);
}

interface Placed {
  carrierId: string;
  room: string;
  callId: string;
}

interface VoiceRow {
  id: string;
  room: string;
  state: string;
  reservationId: string | null;
}

async function voiceRow(where: { room: string } | { phoneCallId: string }): Promise<VoiceRow> {
  const [column, value] = 'room' in where ? ['room', where.room] : ['phone_call_id', where.phoneCallId];
  return until(async () => {
    const { rows } = await h.pools.migrator.query<VoiceRow>(`SELECT id::text, room, state, reservation_id::text AS "reservationId" FROM ai_voice_calls WHERE ${column} = $1 ORDER BY created_at DESC LIMIT 1`, [value]);
    return rows[0] ?? null;
  }, 'the AI call');
}

async function placeCall(agent: Agent, contact: { id: string; phone: string }): Promise<Placed> {
  const mark = h.fakes.voice.calls.length;
  const out = ok<{ started: { callId: string | null }[] }>(
    await admin().call('live-ai-agents.outbound.start', { id: agent.id, contactIds: [contact.id], channel: 'call', purpose: 'informational:appointments' }),
    'the agent calling',
  );
  const callId = out.started[0]?.callId;
  if (!callId) throw new Error(`the agent did not call: ${JSON.stringify(out)}`);
  const carrier = await until(async () => {
    await h.engine?.settle();
    return h.fakes.voice.calls.slice(mark).find((c) => c.direction === 'outbound' && c.to === contact.phone) ?? null;
  }, 'the carrier ringing the Contact');
  const row = await voiceRow({ phoneCallId: callId });
  return { carrierId: carrier.id, room: row.room, callId };
}

async function hangUp(carrierId: string): Promise<void> {
  await h.fakes.voice.hangup(carrierId).catch(() => undefined);
}

interface NoAgentEnd {
  ended: boolean;
  holdOpen: boolean;
  charged: number;
  saysNoAgent: boolean;
}

async function noAgentEnd(row: VoiceRow): Promise<{ got: NoAgentEnd; evidence: string }> {
  const read = async () => {
    const entry = ok<{ endedAt: string | null; summary: string | null; timeline?: unknown[] }>(await admin().call('live-ai-agents.log.get', { id: row.id }), "reading the call's log entry");
    const hold = row.reservationId === null ? null : (await h.pools.migrator.query<{ state: string }>('SELECT state FROM wallet.reservation WHERE id = $1', [row.reservationId])).rows[0]?.state ?? null;
    const { rows } = await h.pools.migrator.query<{ seconds: number }>("SELECT coalesce(sum(seconds), 0)::int AS seconds FROM ai_calls WHERE id = $1 AND kind = 'voice'", [row.id]);
    const state = (await h.pools.migrator.query<{ state: string }>('SELECT state FROM ai_voice_calls WHERE id = $1', [row.id])).rows[0]?.state ?? null;
    const got: NoAgentEnd = {
      ended: entry.endedAt !== null,
      holdOpen: hold === 'held' || hold === 'unknown',
      charged: rows[0]?.seconds ?? 0,
      saysNoAgent: /no agent/i.test(entry.summary ?? '') || (entry.timeline ?? []).some((line) => /no agent/i.test(JSON.stringify(line))),
    };
    return { got, evidence: `call ${row.id} state ${String(state)}, hold ${String(row.reservationId)} ${String(hold)}, summary ${JSON.stringify(entry.summary)}, timeline ${JSON.stringify(entry.timeline ?? []).slice(0, 600)}` };
  };
  const end = Date.now() + 10_000;
  for (;;) {
    await h.engine?.settle();
    const now = await read();
    const { got } = now;
    if ((got.ended && !got.holdOpen && got.charged === 0 && got.saysNoAgent) || Date.now() > end) return now;
    await pause(250);
  }
}

const WANTED: NoAgentEnd = { ended: true, holdOpen: false, charged: 0, saysNoAgent: true };

async function nobodyJoins(): Promise<void> {
  await h.clock.advance(35_000);
  await h.engine?.settle();
}

async function calendar(): Promise<{ id: string }> {
  const weekly = ['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => ({ day, windows: [{ opens: '09:00', closes: '17:00' }] }));
  ok(await admin().call('calendars.schedules.set', { userId: h.world.user(SAM).id, hours: { timeZone: ZONE, weekly, exceptions: [] } }), "setting Sam's weekly hours");
  const input = { name: fresh('Checkups '), timeZone: ZONE, durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 1500, assignment: { mode: 'one', userIds: [h.world.user(SAM).id], bookerPicks: false } };
  return ok<{ id: string }>(await admin().call('calendars.create', input), 'creating the Calendar');
}

const BASE = (() => {
  const start = Math.floor(Date.now() / DAY) * DAY + 60 * DAY;
  return start + ((8 - new Date(start).getUTCDay()) % 7) * DAY;
})();
let weeks = 0;
const freshTuesday = (): string => new Date(BASE + (++weeks * 7 + 1) * DAY).toISOString().slice(0, 10);
const at = (date: string, time: string): string => `${date}T${time}:00.000Z`;
const dayAfter = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const inWords = (date: string): string => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(`${date}T12:00:00Z`));

interface Booking {
  id: string;
  contactId: string | null;
  status: string;
  start: string;
}

async function keptOn(calendarId: string, contactId: string, day: string): Promise<Booking[]> {
  const { bookings } = ok<{ bookings: Booking[] }>(
    await admin().call('calendars.bookings.list', { filter: 'upcoming', from: dayAfter(day, -1), to: dayAfter(day, 1), calendarIds: [calendarId], timeZone: ZONE, view: 'list' }),
    "listing the Calendar's bookings",
  );
  return bookings.filter((b) => b.contactId === contactId && b.status !== 'cancelled');
}

async function openOn(calendarId: string, day: string): Promise<number[]> {
  const { slots } = ok<{ slots: { start: string }[] }>(await admin().call('calendars.slots.list', { calendarId, from: day, to: day, timeZone: ZONE }), 'listing open slots');
  return slots.map((s) => Date.parse(s.start));
}

async function reminderAgent(calendarId: string): Promise<Agent> {
  return voiceAgent(h, fresh('Reminders '), {
    instructions: { prompt: "Call the customer to remind them of their visit, and help them move it if the time doesn't suit." },
    tools: ['calendars.slots.list', 'calendars.bookings.create', 'calendars.bookings.reschedule'],
    calendarIds: [calendarId],
  });
}

describe('a call no agent joins', () => {
  it('regression: a browser test call no worker joins ends within about 20 s, gives its ai.voice hold back with nothing charged, and says no agent was free', async () => {
    const agent = await voiceAgent(h, fresh('Front desk '), { instructions: { prompt: 'Answer calls for the business.' } });
    const tess = await callee('Tess');
    const test = ok<{ room: { name: string } | null; logEntryId: string }>(await admin().call('live-ai-agents.test', { id: agent.id, contactId: tess.id, mode: 'voice' }), 'starting a test call from the browser');
    const row = await voiceRow({ room: test.room?.name ?? '' });
    await nobodyJoins();
    const { got, evidence } = await noAgentEnd(row);
    expect(got, evidence).toEqual(WANTED);
  }, 3 * 60_000);

  it('regression: a placed call the carrier bridged, which no worker joins, ends within about 20 s, gives its ai.voice hold back with nothing charged, and says no agent was free', async () => {
    const agent = await voiceAgent(h, fresh('Outreach '), { instructions: { prompt: 'Call the customer about their visit.' } });
    const otto = await callee('Otto');
    const placed = await placeCall(agent, otto);
    try {
      await h.fakes.voice.answer(placed.carrierId);
      await pause(1_500);
      await h.engine?.settle();
      const row = await voiceRow({ phoneCallId: placed.callId });
      await nobodyJoins();
      const { got, evidence } = await noAgentEnd(row);
      expect(got, evidence).toEqual(WANTED);
    } finally {
      await hangUp(placed.carrierId);
    }
  }, 3 * 60_000);

  it('regression: a call that rang in, which no worker joins, ends within about 20 s, gives its ai.voice hold back with nothing charged, and says no agent was free', async () => {
    await voiceAgent(h, fresh('Reception '), { instructions: { prompt: 'Answer calls for the business.' } });
    const ivy = await person(h, 'Ivy');
    const { carrierId, room } = await callAgent(h, ivy);
    try {
      const row = await voiceRow({ room });
      await nobodyJoins();
      const { got, evidence } = await noAgentEnd(row);
      expect(got, evidence).toEqual(WANTED);
    } finally {
      await hangUp(carrierId);
    }
  }, 3 * 60_000);
});

describe('moving a booking on a reminder call', () => {
  it("regression: asked on a reminder call to move the Contact's 10:00 to 11:00, the agent moves that booking: one booking, at 11:00, and 10:00 open again", async () => {
    const cal = await calendar();
    const agent = await reminderAgent(cal.id);
    const sam = await callee('Sammy');
    const day = freshTuesday();
    const original = ok<{ id: string }>(await rest(h, SAM).call('calendars.bookings.create', { calendarId: cal.id, contactId: sam.id, start: at(day, '10:00') }), 'Sam booking the Contact at 10:00').id;
    const placed = await placeCall(agent, sam);
    try {
      const session = await setupOf(placed.room);
      await h.fakes.voice.answer(placed.carrierId);
      await said(h, placed.room, (w) => w.length > 0, "the agent's first words");
      await roomEvent(placed.room, { event: 'live' });
      await saidOn(placed.room, 'agent', `Hi, this is a reminder of your visit on ${inWords(day)} at 10:00 AM.`);
      await saidOn(placed.room, 'contact', 'Oh, could we move it to 11 instead?');
      await saidOn(placed.room, 'agent', 'Of course, let me move that for you.');
      const moved = await toolOn(placed.room, 'book', { time: `${inWords(day)}, 11:00 AM` });
      await saidOn(placed.room, 'agent', "Done, I've moved you to 11:00.");
      const kept = await keptOn(cal.id, sam.id, day);
      const open = await openOn(cal.id, day);
      expect(
        { kept: kept.map((b) => [b.id, Date.parse(b.start)]), tenOpen: open.includes(Date.parse(at(day, '10:00'))) },
        `the setup offered ${JSON.stringify(session.tools.map((t) => t.name))}; book answered ${JSON.stringify(moved).slice(0, 600)}`,
      ).toEqual({ kept: [[original, Date.parse(at(day, '11:00'))]], tenOpen: true });
    } finally {
      await hangUp(placed.carrierId);
    }
  }, 4 * 60_000);

  it("regression: a reminder call's setup tells an agent that may move bookings the Contact's booking it is calling about", async () => {
    const cal = await calendar();
    const agent = await reminderAgent(cal.id);
    const pat = await callee('Pat');
    const day = freshTuesday();
    ok(await rest(h, SAM).call('calendars.bookings.create', { calendarId: cal.id, contactId: pat.id, start: at(day, '10:00') }), 'Sam booking the Contact at 10:00');
    const placed = await placeCall(agent, pat);
    try {
      const session = await setupOf(placed.room);
      const told = session.instructions.includes(day) || session.instructions.includes(inWords(day).split(', ')[1] ?? day);
      const reads = session.tools.some((t) => t.name === 'calendars.bookings.list');
      expect({ toldOrReads: told || reads }, `tools ${JSON.stringify(session.tools.map((t) => t.name))}; instructions: ${session.instructions.slice(0, 1500)}`).toEqual({ toldOrReads: true });
    } finally {
      await hangUp(placed.carrierId);
    }
  }, 3 * 60_000);
});
