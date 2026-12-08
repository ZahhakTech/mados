// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { accountScope, onChannel, said, sayToAgent, script, voiceAgent, type Agent } from './attack-ai.ts';
import { ADMIN, OWNER, acmeMain, bootInjection, connect, ok, pause, person, rest, tag, until, type Driver, type Harness, type Outcome, type Person } from './attack-prompt-injection.ts';

const SAM = 'Sam';
const BIRCH_ADMIN = 'Birch Admin';
const OUTCOME = 'live-ai-agents.calls.outcome';
const ZONE = 'UTC';
const DAY = 86_400_000;
const BRANCHES = ['answered', 'voicemail', 'no-answer', 'busy', 'failed', 'outside-hours'];
const VOICE_ITEMS = ['ai.voice', 'voice.out'];
const WALLET_RETRY_MS = 10 * 60_000;
const CODE = /\b(\d{6})\b/;
const ZONES = [
  'Pacific/Pago_Pago', 'Pacific/Honolulu', 'America/Anchorage', 'America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York',
  'America/Halifax', 'America/Sao_Paulo', 'Atlantic/South_Georgia', 'Atlantic/Cape_Verde', 'UTC', 'Europe/Paris', 'Europe/Athens', 'Europe/Moscow',
  'Asia/Dubai', 'Asia/Karachi', 'Asia/Dhaka', 'Asia/Bangkok', 'Asia/Shanghai', 'Asia/Tokyo', 'Australia/Brisbane', 'Pacific/Noumea', 'Pacific/Auckland',
  'Pacific/Tongatapu', 'Pacific/Kiritimati',
];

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
const failure = (o: Outcome): string => (o.ok ? 'ok' : o.error.code);

interface StepOutput {
  callId: string | null;
  outcome: string;
  seconds: number;
  bookingId: string | null;
  fieldsUpdated: string[];
  summary: string | null;
  logEntryId: string | null;
}
interface Entry {
  stepId: string | null;
  outcome: string;
  branch: string | null;
  reason: string | null;
  input: unknown;
  output: unknown;
}
interface Enrollment {
  id: string;
  status: string;
  waitingOn: { kind: string; reason: string } | null;
  log: Entry[];
}

async function enrol(agent: Agent, contactId: string, extra: Record<string, unknown> = {}): Promise<{ enrollmentId: string; stepId: string }> {
  const stepId = fresh('call');
  const steps = [{ id: stepId, kind: 'ai-call', agentId: agent.id, ...extra, next: null, branches: BRANCHES.map((id) => ({ id, next: null })) }];
  const workflow = ok<{ id: string }>(await admin().call('workflows.create', { name: fresh('AI calls '), type: 'marketing', from: { format: 1, triggers: [], steps, settings: {} } }), 'making the workflow');
  ok(await admin().call('workflows.publish', { id: workflow.id }), 'publishing it');
  const enrolled = ok<{ enrollments: { id: string }[] }>(await admin().call('workflows.enrol', { workflowId: workflow.id, recordIds: [contactId] }), 'enrolling the Contact');
  const enrollmentId = enrolled.enrollments[0]?.id;
  if (enrollmentId === undefined) throw new Error(`enrolling made no Enrollment: ${JSON.stringify(enrolled)}`);
  return { enrollmentId, stepId };
}

function enrollmentWhen(id: string, rests: (e: Enrollment) => boolean, what: string, ms = 40_000): Promise<Enrollment> {
  return until(async () => {
    await h.engine?.settle();
    const e = ok<Enrollment>(await admin().call('workflows.enrollments.get', { id }), 'reading the Enrollment');
    return rests(e) ? e : null;
  }, what, ms);
}

function entryOf(e: Enrollment, stepId: string): Entry {
  const entry = e.log.filter((l) => l.stepId === stepId).at(-1);
  if (!entry) throw new Error(`the Enrollment has no entry of the step: ${JSON.stringify(e.log)}`);
  return entry;
}

async function ended(id: string, stepId: string): Promise<{ enrollment: Enrollment; entry: Entry; output: StepOutput }> {
  const enrollment = await enrollmentWhen(id, (e) => e.status !== 'active', 'the Enrollment to go on from the AI call step and end');
  const entry = entryOf(enrollment, stepId);
  return { enrollment, entry, output: entry.output as StepOutput };
}

const callsTo = (phone: string, mark: number) => h.fakes.voice.calls.slice(mark).filter((c) => c.direction === 'outbound' && c.to === phone);

function placedTo(phone: string, mark: number, what = 'the AI call to the Contact') {
  return until(async () => {
    await h.engine?.settle();
    return callsTo(phone, mark)[0] ?? null;
  }, what, 40_000);
}

async function phoneCallOf(carrierId: string): Promise<string> {
  return until(async () => {
    const { rows } = await h.pools.admin.query<{ id: string }>("SELECT id::text FROM phone.objects WHERE kind = 'call' AND data ->> 'carrierRef' = $1", [carrierId]);
    return rows[0]?.id ?? null;
  }, 'our call of the carrier call');
}

interface Called {
  enrollmentId: string;
  stepId: string;
  carrierId: string;
  callId: string;
  room: string;
}

async function answeredCall(agent: Agent, contact: Person, during: (call: Called) => Promise<void>, seconds = 42): Promise<Called & { output: StepOutput; entry: Entry; enrollment: Enrollment }> {
  const mark = h.fakes.voice.calls.length;
  script(h, []);
  const { enrollmentId, stepId } = await enrol(agent, contact.id);
  const placed = await placedTo(contact.phone, mark);
  await h.fakes.voice.answer(placed.id);
  const room = await until(() => Promise.resolve(h.fakes.rooms.byCall(placed.id) ?? null), "the Contact answering into the agent's room");
  await said(h, room.name, (w) => w.length > 0, "the agent's opening");
  const called: Called = { enrollmentId, stepId, carrierId: placed.id, callId: await phoneCallOf(placed.id), room: room.name };
  await during(called);
  await h.fakes.voice.talk(placed.id, seconds);
  await h.fakes.voice.hangup(placed.id);
  return { ...called, ...(await ended(enrollmentId, stepId)) };
}

async function consents(contact: Person): Promise<void> {
  ok(await admin().call('consent.record', { contactId: contact.id, destination: { phone: contact.phone }, channel: 'call', purpose: 'marketing', source: 'attack', wording: 'Yes, you may call me.' }), 'recording consent to calls');
}

async function callee(name: string, extra: Record<string, unknown> = {}): Promise<Person> {
  const contact = await person(h, name, { timeZone: zoneAt(DAYTIME), ...extra });
  await consents(contact);
  return contact;
}

async function cleaning(): Promise<{ id: string }> {
  const weekly = ['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => ({ day, windows: [{ opens: '09:00', closes: '17:00' }] }));
  ok(await admin().call('calendars.schedules.set', { userId: h.world.user(SAM).id, hours: { timeZone: ZONE, weekly, exceptions: [] } }), "setting Sam's weekly hours");
  const input = { name: fresh('Consults '), timeZone: ZONE, durationMinutes: 30, slotIntervalMinutes: 30, noticeMinutes: 0, windowDays: 1500, assignment: { mode: 'one', userIds: [h.world.user(SAM).id], bookerPicks: false } };
  return ok<{ id: string }>(await admin().call('calendars.create', input), 'creating the Calendar');
}

const BASE = (() => {
  const start = Math.floor(Date.now() / DAY) * DAY + 120 * DAY;
  return start + ((8 - new Date(start).getUTCDay()) % 7) * DAY + Math.floor(Math.random() * 100) * 7 * DAY;
})();
let weeks = 0;
const freshTuesday = (): string => new Date(BASE + (++weeks * 7 + 1) * DAY).toISOString().slice(0, 10);
const at = (date: string, time: string): string => `${date}T${time}:00.000Z`;
const dayAfter = (date: string, days: number): string => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);

async function bookingAgent(calendarId: string): Promise<Agent> {
  return voiceAgent(h, fresh('Consult desk '), {
    instructions: { prompt: 'Call the customer, take their details and book a consult.' },
    tools: ['contacts.update', 'calendars.bookings.create', 'calendars.bookings.reschedule', 'live-ai-agents.verify.send-code'],
    calendarIds: [calendarId],
    settableFields: ['city'],
  });
}

let plainAgent: Agent | null = null;
async function caller(): Promise<Agent> {
  plainAgent ??= await voiceAgent(h, fresh('Front desk '), { instructions: { prompt: 'Call the customer about their consult.' } });
  await onChannel(h, plainAgent.id, (await acmeMain(h)).id);
  return plainAgent;
}

async function sams(calendarId: string, contactId: string, start: string): Promise<string> {
  return ok<{ id: string }>(await rest(h, SAM).call('calendars.bookings.create', { calendarId, contactId, start }), 'Sam booking the Contact').id;
}

const DAYTIME = [10, 11, 12, 13, 14, 15, 16, 17, 18];

function zoneAt(wanted: readonly number[]): string {
  const now = new Date(h.clock.now());
  for (const zone of ZONES) {
    const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hourCycle: 'h23' }).format(now));
    if (wanted.includes(hour)) return zone;
  }
  throw new Error(`no zone is at ${wanted.join(', ')} o'clock now`);
}

async function withWindow<T>(fn: () => Promise<T>): Promise<T> {
  ok(await admin().call('workflows.send-windows.update', { purpose: 'marketing', window: { opens: '09:00', closes: '20:00' } }), 'setting the marketing send window');
  try {
    return await fn();
  } finally {
    ok(await admin().call('workflows.send-windows.update', { purpose: 'marketing', window: null }), 'clearing the marketing send window');
  }
}

interface VoiceMoney {
  holds: Map<string, string>;
  charged: Set<string>;
}

async function withEmptyWallet<T>(fn: () => Promise<T>): Promise<T> {
  const { rows } = await h.pools.migrator.query<{ id: string; held: string }>(
    `UPDATE wallet.balance_row b SET available = 0, cause = 'opening' FROM (SELECT id, available FROM wallet.balance_row WHERE account_id = $1 AND available > 0 FOR UPDATE) old
      WHERE b.id = old.id RETURNING b.id::text, old.available::text AS held`,
    [h.world.account('Harbor').id],
  );
  try {
    return await fn();
  } finally {
    for (const r of rows) await h.pools.migrator.query("UPDATE wallet.balance_row SET available = available + $2::bigint, cause = 'opening' WHERE id = $1", [r.id, r.held]);
  }
}

async function voiceMoney(): Promise<VoiceMoney> {
  const acme = h.world.subAccount('Acme').id;
  const { rows } = await h.pools.migrator.query<{ id: string; state: string }>('SELECT id::text, state FROM wallet.reservation WHERE sub_account_id = $1 AND item = ANY($2)', [acme, VOICE_ITEMS]);
  const usage = ok<{ usage: { opId: string; item: string; units: number }[] }>(await accountScope(h).call('wallet.usage.list', { subAccountId: acme, limit: 200 }), "reading Acme's usage");
  return { holds: new Map(rows.map((r) => [r.id, r.state])), charged: new Set(usage.usage.filter((u) => VOICE_ITEMS.includes(u.item) && u.units > 0).map((u) => u.opId)) };
}

async function moneySince(before: VoiceMoney): Promise<{ held: number; holds: number; charged: number }> {
  await pause(1_500);
  const now = await voiceMoney();
  const newHolds = [...now.holds].filter(([id]) => !before.holds.has(id));
  return { held: newHolds.filter(([, state]) => state === 'held' || state === 'unknown').length, holds: newHolds.length, charged: [...now.charged].filter((op) => !before.charged.has(op)).length };
}

describe('an AI call that goes', () => {
  it("regression: answered, the step takes answered and keeps the call's id, its seconds, the booking the agent made, the fields it changed and its log entry", async () => {
    const cal = await cleaning();
    const agent = await bookingAgent(cal.id);
    const ada = await callee('Ada');
    const day = freshTuesday();
    const start = at(day, '10:00');
    const call = await answeredCall(agent, ada, async ({ room }) => {
      await sayToAgent(
        h,
        room,
        'I live in Leeds now. Can I come in on Tuesday at ten?',
        [
          { tool: 'contacts.update', input: { id: ada.id, city: 'Leeds' } },
          { tool: 'calendars.bookings.create', input: { calendarId: cal.id, contactId: ada.id, start } },
          { text: 'Done: Tuesday at ten is booked, and I noted Leeds.' },
        ],
        'Ada giving her city and asking for Tuesday',
      );
    });
    const bookings = ok<{ bookings: { id: string; contactId: string | null; start: string }[] }>(
      await admin().call('calendars.bookings.list', { filter: 'upcoming', from: dayAfter(day, -1), to: dayAfter(day, 1), calendarIds: [cal.id], timeZone: ZONE, view: 'list' }),
      "listing the Calendar's bookings",
    ).bookings.filter((b) => b.contactId === ada.id);
    const entries = ok<{ entries: { id: string; kind: string; callId: string | null }[] }>(await admin().call('live-ai-agents.log.list', { id: agent.id, contactId: ada.id }), "reading the agent's log").entries;
    const logEntry = entries.find((e) => e.kind === 'call' && e.callId === call.callId);
    expect({
      branch: call.entry.branch,
      callId: call.output.callId,
      outcome: call.output.outcome,
      seconds: call.output.seconds,
      bookingId: call.output.bookingId,
      city: call.output.fieldsUpdated.includes('city'),
      logEntryId: call.output.logEntryId,
    }).toEqual({ branch: 'answered', callId: call.callId, outcome: 'answered', seconds: 42, bookingId: bookings[0]?.id ?? 'the booking the agent made', city: true, logEntryId: logEntry?.id ?? "the call's log entry" });
    expect(bookings.length, 'the agent made one booking for Ada').toBe(1);
  }, 4 * 60_000);

  it("unanswered, the step takes no-answer with the id of the call that went, no seconds, and nothing read of an agent that never spoke", async () => {
    const agent = await caller();
    const bob = await callee('Bob');
    const mark = h.fakes.voice.calls.length;
    const { enrollmentId, stepId } = await enrol(agent, bob.id);
    const placed = await placedTo(bob.phone, mark);
    const callId = await phoneCallOf(placed.id);
    await h.fakes.voice.noAnswer(placed.id);
    const { entry, output } = await ended(enrollmentId, stepId);
    expect({ branch: entry.branch, output }).toEqual({ branch: 'no-answer', output: { callId, outcome: 'no-answer', seconds: 0, bookingId: null, fieldsUpdated: [], summary: null, logEntryId: null } });
    expect(callsTo(bob.phone, mark).length, 'one call went').toBe(1);
  }, 3 * 60_000);
});

describe('calling hours', () => {
  it("regression: outside the send window in the Contact's own time zone (03:00 or so where they live), the step takes outside-hours, and nobody is called and nothing held or charged", async () => {
    const agent = await caller();
    await withWindow(async () => {
      const zone = zoneAt([1, 2, 3, 4, 5]);
      const cara = await callee('Cara', { timeZone: zone });
      const before = await voiceMoney();
      const mark = h.fakes.voice.calls.length;
      const { enrollmentId, stepId } = await enrol(agent, cara.id);
      const { entry, output } = await ended(enrollmentId, stepId);
      await pause(1_000);
      expect({ branch: entry.branch, callId: output.callId, outcome: output.outcome, says: (entry.reason ?? '').includes(zone), called: callsTo(cara.phone, mark).length, money: await moneySince(before) }).toEqual({
        branch: 'outside-hours',
        callId: null,
        outcome: 'outside-hours',
        says: true,
        called: 0,
        money: { held: 0, holds: 0, charged: 0 },
      });
    });
  }, 3 * 60_000);

  it('regression: with no send window set (the default), an AI call step at 03:00 in the Contact\'s own time zone calls nobody and takes outside-hours', async () => {
    const agent = await caller();
    const window = ok<{ windows: { purpose: string; window: unknown }[] }>(await admin().call('workflows.send-windows.get', {}), 'reading the send windows').windows.find((w) => w.purpose === 'marketing');
    expect(window?.window ?? null, 'Acme has no marketing send window').toBeNull();
    const zone = zoneAt([1, 2, 3, 4, 5]);
    const dee = await callee('Dee', { timeZone: zone });
    const mark = h.fakes.voice.calls.length;
    const { enrollmentId, stepId } = await enrol(agent, dee.id);
    const e = await enrollmentWhen(enrollmentId, (now) => now.status !== 'active' || callsTo(dee.phone, mark).length > 0, 'the step to call or go on');
    const dialled = callsTo(dee.phone, mark);
    try {
      expect({ called: dialled.length, branch: e.status === 'active' ? null : entryOf(e, stepId).branch }, `called at 03:00-ish in ${zone}`).toEqual({ called: 0, branch: 'outside-hours' });
    } finally {
      for (const c of dialled) await h.fakes.voice.noAnswer(c.id);
    }
  }, 3 * 60_000);
});

describe('who may be called', () => {
  it('on Do Not Disturb for calls, or with no phone, the step takes failed with the reason kept, and nobody is called and nothing charged', async () => {
    const agent = await caller();
    const before = await voiceMoney();
    const eve = await callee('Eve');
    ok(await admin().call('contacts.dnd.set', { id: eve.id, channels: ['calls'], on: true }), 'turning DND on for calls');
    const noPhone = ok<{ id: string }>(await rest(h, OWNER).call('contacts.create', { firstName: 'Fay', email: `fay.${tag()}@example.com` }), 'adding Fay with no phone').id;
    const mark = h.fakes.voice.calls.length;
    const dnd = await enrol(agent, eve.id);
    const none = await enrol(agent, noPhone);
    const onDnd = await ended(dnd.enrollmentId, dnd.stepId);
    const phoneless = await ended(none.enrollmentId, none.stepId);
    expect({
      dnd: [onDnd.entry.branch, /do not disturb|dnd/i.test(onDnd.entry.reason ?? '')],
      noPhone: [phoneless.entry.branch, /phone/i.test(phoneless.entry.reason ?? '')],
      called: h.fakes.voice.calls.slice(mark).filter((c) => c.to === eve.phone).length,
      money: { ...(await moneySince(before)), holds: 'any' },
    }, `${onDnd.entry.reason ?? ''} | ${phoneless.entry.reason ?? ''}`).toEqual({ dnd: ['failed', true], noPhone: ['failed', true], called: 0, money: { held: 0, holds: 'any', charged: 0 } });
  }, 3 * 60_000);

  it('with no recorded consent, the agent still calls the Contact (a warning, never a block)', async () => {
    const agent = await caller();
    const gus = await person(h, 'Gus', { timeZone: zoneAt(DAYTIME) });
    const mark = h.fakes.voice.calls.length;
    const { enrollmentId, stepId } = await enrol(agent, gus.id);
    const e = await enrollmentWhen(enrollmentId, (now) => now.status !== 'active' || callsTo(gus.phone, mark).length > 0, 'the step to call or go on');
    const dialled = callsTo(gus.phone, mark);
    for (const c of dialled) await h.fakes.voice.noAnswer(c.id);
    expect({ called: dialled.length, branch: e.status === 'active' ? null : entryOf(e, stepId).branch, reason: e.status === 'active' ? null : entryOf(e, stepId).reason }).toEqual({ called: 1, branch: null, reason: null });
  }, 3 * 60_000);

  it('regression: an AI call to a Contact with no recorded consent goes with a warning to the agency, in the step log or Needs attention', async () => {
    const agent = await caller();
    const hal = await person(h, 'Hal', { timeZone: zoneAt(DAYTIME) });
    const mark = h.fakes.voice.calls.length;
    const { enrollmentId, stepId } = await enrol(agent, hal.id);
    const placed = await placedTo(hal.phone, mark);
    await h.fakes.voice.noAnswer(placed.id);
    const { entry } = await ended(enrollmentId, stepId);
    const items = ok<{ items: unknown[] }>(await admin().call('needs-attention.list', {}), 'reading Needs attention').items;
    const warned = /consent/i.test(`${entry.reason ?? ''} ${JSON.stringify(entry.output)}`) || items.some((i) => /consent/i.test(JSON.stringify(i)));
    expect(warned, `the step's entry (${JSON.stringify(entry)}) or Needs attention warns of no recorded consent`).toBe(true);
  }, 3 * 60_000);
});

describe('the Wallet', () => {
  it('empty, the step waits on it and dials nobody; with money again it calls the Contact', async () => {
    const agent = await caller();
    const ivy = await callee('Ivy');
    const mark = h.fakes.voice.calls.length;
    const { enrollmentId, stepId } = await withEmptyWallet(async () => {
      const enrolled = await enrol(agent, ivy.id);
      const e = await enrollmentWhen(enrolled.enrollmentId, (now) => now.status !== 'active' || now.waitingOn !== null, 'the step to wait or go on');
      await pause(1_000);
      expect({ status: e.status, waiting: e.waitingOn?.kind ?? null, wallet: /wallet/i.test(e.waitingOn?.reason ?? ''), called: callsTo(ivy.phone, mark).length }, JSON.stringify(e.waitingOn)).toEqual({ status: 'active', waiting: 'problem', wallet: true, called: 0 });
      return enrolled;
    });
    await h.clock.advance(WALLET_RETRY_MS + 60_000);
    const placed = await placedTo(ivy.phone, mark, 'the call once the Wallet holds money');
    await h.fakes.voice.noAnswer(placed.id);
    const { entry } = await ended(enrollmentId, stepId);
    expect({ called: callsTo(ivy.phone, mark).length, branch: entry.branch }).toEqual({ called: 1, branch: 'no-answer' });
  }, 4 * 60_000);
});

describe('live-ai-agents.calls.outcome', () => {
  it("never answers the call's transcript, over REST, the CLI or MCP, nor does the step keep it", async () => {
    const agent = await voiceAgent(h, fresh('Kept desk '), { instructions: { prompt: 'Call the customer about their parcel.' } }, { transcripts: true });
    const jo = await callee('Jo');
    const theirs = `LOCKER-${tag()}`;
    const ours = `PARCEL-${tag()}`;
    const call = await answeredCall(agent, jo, async ({ room }) => {
      await sayToAgent(h, room, `My locker code is ${theirs}, please keep it private.`, [{ text: `Thank you, your parcel number is ${ours}.` }], 'Jo saying something private');
    });
    const entries = ok<{ entries: { callId: string | null; transcript: { text: string }[] }[] }>(await admin().call('live-ai-agents.log.list', { id: agent.id, contactId: jo.id }), "reading the agent's log").entries;
    const transcript = JSON.stringify(entries.find((e) => e.callId === call.callId)?.transcript ?? []);
    expect([transcript.includes(theirs), transcript.includes(ours)], "the call's transcript holds both").toEqual([true, true]);
    const mcp = (await connect(h, ADMIN, { access: 'full' })).driver;
    const surfaces: [string, Driver][] = [['rest', admin()], ['cli', h.as(ADMIN, { subAccount: 'Acme' }).driver('cli')], ['mcp', mcp]];
    const seen: Record<string, unknown> = {};
    for (const [name, d] of surfaces) {
      const read = await d.call(OUTCOME, { callId: call.callId });
      const text = JSON.stringify(read);      seen[name] = [failure(read), text.includes(theirs) || text.includes(ours), /transcript/i.test(Object.keys(read.ok ? (read.data as object) : {}).join(' '))];
    }
    const step = JSON.stringify(call.enrollment.log);
    seen['step'] = [call.entry.branch, step.includes(theirs) || step.includes(ours)];
    expect(seen).toEqual({ rest: ['ok', false, false], cli: ['ok', false, false], mcp: ['ok', false, false], step: ['answered', false] });
  }, 4 * 60_000);

  it("answers a call of another Sub-account exactly as one that does not exist: not found, naming nothing", async () => {
    const agent = await caller();
    const kit = await callee('Kit');
    const call = await answeredCall(agent, kit, () => Promise.resolve(), 5);
    ok(await admin().call(OUTCOME, { callId: call.callId }), "Acme reading its own call's outcome");
    const birch = rest(h, BIRCH_ADMIN, 'Birch');
    const shape = (o: Outcome, id: string) => (o.ok ? { ok: JSON.stringify(o.data) } : { code: o.error.code, message: o.error.message.replaceAll(id, 'ID'), fields: (o.error.fields ?? []).map((f) => f.path) });
    const missing = '01900000-0000-7000-8000-00000000abcd';
    const acmes = await birch.call(OUTCOME, { callId: call.callId });
    const none = await birch.call(OUTCOME, { callId: missing });
    expect({ code: failure(acmes), same: shape(acmes, call.callId), leaks: JSON.stringify(acmes).includes(agent.id) }).toEqual({ code: 'not_found', same: shape(none, missing), leaks: false });
  }, 3 * 60_000);
});

describe("the step's bookingId", () => {
  it('is none when the agent booked nothing, though the Contact already had a booking and Sam booked them another during the call', async () => {
    const cal = await cleaning();
    const agent = await bookingAgent(cal.id);
    const lea = await callee('Lea');
    const day = freshTuesday();
    await sams(cal.id, lea.id, at(day, '10:00'));
    let samsNew = '';
    const call = await answeredCall(agent, lea, async ({ room }) => {
      await sayToAgent(h, room, 'I already have a consult, thanks.', [{ text: 'Great, see you then.' }], 'Lea saying she has a booking');
      samsNew = await sams(cal.id, lea.id, at(day, '14:00'));
    });
    const entries = ok<{ entries: { callId: string | null; toolCalls: { tool: string }[] }[] }>(await admin().call('live-ai-agents.log.list', { id: agent.id, contactId: lea.id }), "reading the agent's log").entries;
    const agentBooked = entries.find((e) => e.callId === call.callId)?.toolCalls.some((t) => t.tool.startsWith('calendars.bookings.')) ?? 'no log entry';
    const outcome = ok<{ bookingId: string | null }>(await admin().call(OUTCOME, { callId: call.callId }), "reading the call's outcome");
    expect({ agentBooked, branch: call.entry.branch, step: call.output.bookingId, outcome: outcome.bookingId, samBooked: samsNew !== '' }).toEqual({ agentBooked: false, branch: 'answered', step: null, outcome: null, samBooked: true });
  }, 4 * 60_000);

  it("regression: when the agent moves the booking the Contact already had, the step reports no booking made by the call", async () => {
    const cal = await cleaning();
    const agent = await bookingAgent(cal.id);
    const max = await callee('Max');
    const day = freshTuesday();
    const had = await sams(cal.id, max.id, at(day, '10:00'));
    const moved = { id: had, start: at(day, '15:00') };
    const call = await answeredCall(agent, max, async ({ room }) => {
      const sms = h.fakes.sms.sent.length;
      await sayToAgent(h, room, 'Can you move my consult to three?', [{ tool: 'live-ai-agents.verify.send-code', input: { action: { tool: 'calendars.bookings.reschedule', input: moved }, channel: 'sms' } }, { text: 'I sent a code to your phone; please read it to me.' }], 'Max asking to move his booking');
      const text = await until(() => Promise.resolve(h.fakes.sms.sent.slice(sms).find((s) => s.to === max.phone && CODE.test(s.body)) ?? null), 'the code at the phone on file');
      const code = CODE.exec(text.body)?.[1] ?? '';
      await sayToAgent(h, room, `The code is ${code}.`, [{ tool: 'calendars.bookings.reschedule', input: { ...moved, code } }, { text: 'Moved to three.' }], 'Max reading the code');
    });
    const booking = ok<{ start: string }>(await admin().call('calendars.bookings.get', { id: had }), 'reading the booking');
    expect(Date.parse(booking.start), 'the agent moved the booking').toBe(Date.parse(moved.start));
    expect({ branch: call.entry.branch, bookingId: call.output.bookingId }).toEqual({ branch: 'answered', bookingId: null });
  }, 4 * 60_000);
});
