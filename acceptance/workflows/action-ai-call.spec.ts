// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import type { Harness } from '../../tests/src/boot.ts';
import type { BindingFile, Bindings, Expect } from '../../tests/src/acceptance/types.ts';
import { BOOK_TOOLS, K, WEEKDAYS, addDays, calendar, freshDay, hours, instant, oneUser, workHours } from '../_support/calendars.ts';
import { ACCOUNT_TOOLS } from '../_support/messaging.ts';
import { A, VOICE_TOOLS, adminOf, liveAgent, roomOf, said, sayToAgent, script, voiceAgent, type Agent, type AgentInput } from '../_support/live-agents.ts';
import { withEmptyWallet } from '../_support/wallet.ts';
import {
  ADMIN, C, CAST_TOOLS, RUN_TOOLS, USER, W, ada, bob, call, done, enrol, key, live, manual, mentions, poll, rest, settle, stepLog, type Enrollment, type Step,
} from '../_support/workflows.ts';
import { REFUSED, addRefused, consent, mainNumber } from './helpers-actions-a.ts';

const BRANCHES = ['answered', 'voicemail', 'no-answer', 'busy', 'failed', 'outside-hours'] as const;
const WALLET_RETRY_MS = 10 * 60_000;
const ZONE = 'UTC';

interface Kept {
  callId: string | null;
  outcome: string;
  seconds: number;
  bookingId: string | null;
  fieldsUpdated: string[];
  summary: string | null;
}

function aiCall(agentId: string, channelAccountId: string, id = key('aicall')): Step {
  return { id, kind: 'ai-call', agentId, channelAccountId, branches: BRANCHES.map((b) => ({ id: b, next: null })) } as Step;
}

function zoneWhere(at: number, from: number, to: number): string {
  const zones = ['Pacific/Honolulu', 'America/Los_Angeles', 'America/New_York', 'Europe/London', 'Asia/Kolkata', 'Asia/Tokyo', 'Australia/Sydney', 'Pacific/Auckland'];
  const hourIn = (zone: string) => Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: zone }).format(new Date(at)));
  const zone = zones.find((z) => hourIn(z) >= from && hourIn(z) < to);
  if (zone === undefined) throw new Error(`no zone has a local hour from ${from} to before ${to} at ${new Date(at).toISOString()}`);
  return zone;
}

const dayZone = (h: Harness): string => zoneWhere(h.clock.now(), 10, 19);

async function withFrontDesk<T>(h: Harness, expect: Expect, definition: AgentInput, fn: (agent: Agent, mainId: string) => Promise<T>): Promise<T> {
  const main = await mainNumber(h, expect);
  const agent = await voiceAgent(h, expect, { instructions: { prompt: 'Call the customer, take their details and book a consult.' }, ...definition });
  try {
    return await fn(agent, main.id);
  } finally {
    await call(adminOf(h), A.ChannelsSet, { id: agent.id, channelAccountIds: [] });
  }
}

async function callee(h: Harness, expect: Expect, who: typeof ada): Promise<{ id: string; phone: string }> {
  const c = await who(h, expect, { timeZone: dayZone(h) });
  if (!c.phone) throw new Error('the cast Contact has no phone');
  await consent(h, expect, c.id, { phone: c.phone }, 'call');
  return { id: c.id, phone: c.phone };
}

const callsTo = (h: Harness, phone: string, mark: number) => h.fakes.voice.calls.slice(mark).filter((c) => c.direction === 'outbound' && c.to === phone);

function placedTo(h: Harness, phone: string, mark: number, what = 'the AI call to the Contact') {
  return poll(async () => {
    await h.engine?.settle();
    return callsTo(h, phone, mark)[0] ?? null;
  }, what, 40_000);
}

function over(h: Harness, expect: Expect, id: string, what: string): Promise<Enrollment> {
  return settle(h, expect, id, (e) => e.status !== 'active', what, USER, 60_000);
}

function entryOf(expect: Expect, e: Enrollment, stepId: string, what: string): { branch: string | null; reason: string; kept: Kept } {
  const entry = stepLog(expect, e, stepId, what);
  return { branch: entry.branch, reason: entry.reason ?? '', kept: (entry.output ?? {}) as Kept };
}

async function consults(h: Harness, expect: Expect) {
  await workHours(h, expect, USER, hours(ZONE, WEEKDAYS, [['09:00', '17:00']]));
  return calendar(h, expect, 'Consults', { timeZone: ZONE, assignment: oneUser(h, USER) });
}

const FRONT_DESK_TOOLS = [...VOICE_TOOLS, ...ACCOUNT_TOOLS, 'consent.record'];
const STEP = [...RUN_TOOLS, ...CAST_TOOLS, ...FRONT_DESK_TOOLS];

export const uses: BindingFile['uses'] = {
  'workflows.action.ai-call.ac1': [...STEP, ...BOOK_TOOLS, 'calendars.bookings.list', 'contacts.update'],
  'workflows.action.ai-call.ac2': [...REFUSED, ...FRONT_DESK_TOOLS],
  'workflows.action.ai-call.ac3': [...STEP, 'contacts.dnd.set'],
  'workflows.action.ai-call.ac4': [...STEP, 'workflows.send-windows.get', 'workflows.send-windows.update'],
  'workflows.action.ai-call.ac5': STEP,
  'workflows.action.ai-call.ac6': STEP,
};

const bound = {
  'workflows.action.ai-call.ac1': async ({ h, expect }) => {
    const cal = await consults(h, expect);
    const definition = { tools: ['contacts.update', 'calendars.slots.list', 'calendars.bookings.create'], calendarIds: [cal.id], settableFields: ['city'] };
    await withFrontDesk(h, expect, definition, async (agent, mainId) => {
      const a = await callee(h, expect, ada);
      const step = aiCall(agent.id, mainId);
      const wf = await live(h, expect, 'Book a consult', manual([step]));
      const mark = h.fakes.voice.calls.length;
      script(h, []);
      const started = await enrol(h, expect, wf.id, a.id);
      const placed = await placedTo(h, a.phone, mark);
      await h.fakes.voice.answer(placed.id);
      const room = await roomOf(h, placed.id, "Ada answering into the agent's room");
      await said(h, room.name, (w) => w.length > 0, "the agent's opening");
      const day = freshDay(1);
      const start = instant(day, '10:00', ZONE);
      await sayToAgent(
        h,
        room.name,
        'I live in Leeds now. Can I come in on Tuesday at ten?',
        [
          { tool: 'contacts.update', input: { id: a.id, city: 'Leeds' } },
          { tool: 'calendars.bookings.create', input: { calendarId: cal.id, contactId: a.id, start } },
          { text: 'Done: Tuesday at ten is booked, and I noted Leeds.' },
        ],
        'Ada gives her city and books a meeting',
      );
      await h.fakes.voice.talk(placed.id, 42);
      await h.fakes.voice.hangup(placed.id);
      const e = await over(h, expect, started.id, 'Ada going on from the AI call step');
      const { branch, kept } = entryOf(expect, e, step.id, 'the AI call step');
      const list = await done(expect, rest(h, ADMIN), K.BookingList, { filter: 'upcoming', from: addDays(day, -1), to: addDays(day, 1), calendarIds: [cal.id], timeZone: ZONE, view: 'list' }, "the Consults bookings");
      const booked = list.bookings.filter((b) => b.contactId === a.id);
      expect.equal(booked.length, 1, 'the agent booked one meeting for Ada');
      expect.equal(branch, 'answered', "Ada takes the 'answered' branch");
      expect.equal(kept.bookingId, booked[0]?.id, "the step keeps the booking's id");
      expect.ok(Array.isArray(kept.fieldsUpdated) && kept.fieldsUpdated.includes('city'), `city is among the fields updated: ${JSON.stringify(kept.fieldsUpdated)}`);
      expect.equal(kept.seconds, 42, "the step keeps the call's seconds");
      expect.ok(typeof kept.summary === 'string' && kept.summary.trim() !== '', `the step keeps the call's summary: ${JSON.stringify(kept)}`);
    });
  },

  'workflows.action.ai-call.ac2': async ({ h, expect }) => {
    const main = await mainNumber(h, expect);
    const agent = await liveAgent(h, expect);
    await addRefused(h, expect, 'Book a consult', aiCall(agent.id, main.id));
  },

  'workflows.action.ai-call.ac3': async ({ h, expect }) => {
    await withFrontDesk(h, expect, {}, async (agent, mainId) => {
      const b = await callee(h, expect, bob);
      await done(expect, rest(h, ADMIN), C.DndSet, { id: b.id, channels: ['calls'], on: true }, 'Bob turns DND on for calls');
      const step = aiCall(agent.id, mainId);
      const wf = await live(h, expect, 'Book a consult', manual([step]));
      const mark = h.fakes.voice.calls.length;
      const started = await enrol(h, expect, wf.id, b.id);
      const e = await over(h, expect, started.id, 'Bob going on from the AI call step');
      await h.engine?.settle();
      const { branch, reason } = entryOf(expect, e, step.id, 'the AI call step');
      expect.equal(callsTo(h, b.phone, mark).length, 0, 'no call is placed');
      expect.equal(branch, 'failed', "Bob takes the 'failed' branch");
      expect.ok(/\bdnd\b|do not disturb/i.test(reason), `the step log gives the DND reason: ${reason}`);
    });
  },

  'workflows.action.ai-call.ac4': async ({ h, expect }) => {
    await withFrontDesk(h, expect, {}, async (agent, mainId) => {
      const a = await callee(h, expect, ada);
      const before = (await done(expect, rest(h, ADMIN), W.SendWindowsGet, {}, 'reading the send windows')).windows.find((w) => w.purpose === 'marketing');
      try {
        await done(expect, rest(h, ADMIN), W.SendWindowsUpdate, { purpose: 'marketing', window: { opens: '06:00', closes: '07:00' } }, 'the marketing window is 6:00 to 7:00');
        const step = aiCall(agent.id, mainId);
        const wf = await live(h, expect, 'Book a consult', manual([step]));
        const mark = h.fakes.voice.calls.length;
        const started = await enrol(h, expect, wf.id, a.id);
        const e = await over(h, expect, started.id, 'Ada going on from the AI call step');
        await h.engine?.settle();
        const { branch, kept } = entryOf(expect, e, step.id, 'the AI call step');
        expect.equal(callsTo(h, a.phone, mark).length, 0, 'nobody is called');
        expect.equal([branch, kept.callId], ['outside-hours', null], "Ada takes the 'outside-hours' branch");
      } finally {
        await call(rest(h, ADMIN), W.SendWindowsUpdate, { purpose: 'marketing', window: before?.window ?? null });
      }
    });
  },

  'workflows.action.ai-call.ac5': async ({ h, expect }) => {
    await withFrontDesk(h, expect, {}, async (agent, mainId) => {
      const a = await callee(h, expect, ada);
      const step = aiCall(agent.id, mainId);
      const wf = await live(h, expect, 'Book a consult', manual([step]));
      const mark = h.fakes.voice.calls.length;
      const started = await enrol(h, expect, wf.id, a.id);
      const placed = await placedTo(h, a.phone, mark);
      await h.fakes.voice.noAnswer(placed.id);
      const e = await over(h, expect, started.id, 'Ada going on from the AI call step');
      const { branch, kept } = entryOf(expect, e, step.id, 'the AI call step');
      expect.equal(branch, 'no-answer', "Ada takes the 'no-answer' branch");
      expect.equal(kept.bookingId, null, 'the step keeps no booking');
    });
  },

  'workflows.action.ai-call.ac6': async ({ h, expect }) => {
    await withFrontDesk(h, expect, {}, async (agent, mainId) => {
      const a = await callee(h, expect, ada);
      const step = aiCall(agent.id, mainId);
      const wf = await live(h, expect, 'Book a consult', manual([step]));
      const mark = h.fakes.voice.calls.length;
      const started = await withEmptyWallet(h, async () => {
        const enrolled = await enrol(h, expect, wf.id, a.id);
        const e = await settle(h, expect, enrolled.id, (x) => x.status !== 'active' || x.waitingOn !== null, 'the step to wait or go on');
        await h.engine?.settle();
        expect.equal(callsTo(h, a.phone, mark).length, 0, 'no call is placed while the Wallet is empty');
        expect.equal({ status: e.status, at: e.currentStepId, waiting: e.waitingOn?.kind ?? null }, { status: 'active', at: step.id, waiting: 'problem' }, `Ada waits at the step: ${JSON.stringify(e.waitingOn)}`);
        mentions(expect, e.waitingOn?.reason ?? '', ['wallet'], 'it waits on the Wallet');
        return enrolled;
      });
      await h.clock.advance(WALLET_RETRY_MS + 60_000);
      const placed = await placedTo(h, a.phone, mark, 'the call once the Wallet is topped up');
      await h.fakes.voice.noAnswer(placed.id);
      const e = await over(h, expect, started.id, 'Ada going on from the AI call step');
      expect.equal([callsTo(h, a.phone, mark).length, entryOf(expect, e, step.id, 'the AI call step').branch], [1, 'no-answer'], 'once topped up the step calls Ada once and goes on');
    });
  },
} satisfies Bindings;

const FAILING: Record<string, string> = {};

export const pending: BindingFile['pending'] = FAILING;

export const failing: Bindings = Object.fromEntries(Object.entries(bound).filter(([key]) => key in FAILING));

export default Object.fromEntries(Object.entries(bound).filter(([key]) => !(key in FAILING))) satisfies Bindings;
